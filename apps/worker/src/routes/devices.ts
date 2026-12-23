/** Device pairing, listing and revocation. */

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type {
  Credentials,
  Device,
  PairCodeResponse,
  PairRequest,
  RenameDeviceRequest,
  RevokeDeviceRequest,
  SetDeviceKeyRequest,
} from "@clipsync/protocol";
import { requireDevice, type AuthVars } from "../auth";
import { accountLimit, passphraseLimit, rateLimit } from "../limits";
import { getUserById, KEY_VOUCHER_PATTERN, PUBLIC_KEY_PATTERN, toDevice, type DeviceRow, type UserRow } from "../db";
import { provesPassphrase } from "../at-rest";
import { newPairCode, normalisePairCode, sha256 } from "../ids";
import { assertDeviceName, assertPlatform, createDevice } from "./auth";

const PAIR_CODE_TTL_MS = 10 * 60 * 1000;

export const deviceRoutes = new Hono<{ Bindings: Env; Variables: AuthVars }>()

  /** Mint a single-use pairing code from an already-trusted device. */
  .post("/pair-code", requireDevice, accountLimit("pair-code"), async (c) => {
    const code = newPairCode();
    const expiresAt = Date.now() + PAIR_CODE_TTL_MS;

    await c.env.DB.batch([
      // Codes are cheap; expired rows are not worth a cron.
      c.env.DB.prepare("DELETE FROM pair_codes WHERE expires_at < ?").bind(
        Date.now(),
      ),
      c.env.DB.prepare(
        `INSERT INTO pair_codes (code_hash, user_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)`,
      ).bind(await sha256(code), c.var.device.userId, Date.now(), expiresAt),
    ]);

    return c.json<PairCodeResponse>({ code, expiresAt });
  })

  /**
   * Redeem a pairing code. Unauthenticated by necessity -- the code *is* the
   * credential, so it is single-use and short-lived.
   */
  .post("/pair", rateLimit("UNAUTH_LIMIT", "pair"), async (c) => {
    const body = await c.req.json<PairRequest>().catch(() => null);
    if (!body || typeof body.code !== "string") {
      throw new HTTPException(400, { message: "code is required" });
    }

    const name = assertDeviceName(body.deviceName);
    const platform = assertPlatform(body.platform);
    const codeHash = await sha256(normalisePairCode(body.code));

    // Claim the code before issuing anything: the UPDATE is the mutex, so two
    // racing redemptions cannot both win.
    const claimed = await c.env.DB.prepare(
      `UPDATE pair_codes SET used_at = ?
        WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
        RETURNING user_id`,
    )
      .bind(Date.now(), codeHash, Date.now())
      .first<{ user_id: string }>();

    if (!claimed) {
      throw new HTTPException(400, {
        message: "pairing code is invalid, expired or already used",
      });
    }

    const user = await getUserById(c.env, claimed.user_id);
    if (!user) throw new HTTPException(500, { message: "account missing" });

    const { deviceId, token } = await createDevice(
      c.env.DB,
      claimed.user_id,
      name,
      platform,
    );

    return c.json<Credentials>({
      userId: claimed.user_id,
      deviceId,
      token,
      kdfSalt: user.kdf_salt,
      kdf: user.kdf,
      wrappedVaultKey: user.wrapped_vault_key,
      keyEpoch: user.key_epoch,
    });
  })

  /**
   * Register this device's long-term public key, so a re-key can seal the new
   * vault key to it. Replacing it is allowed: a browser that lost its
   * IndexedDB, or an agent whose config was rewritten, needs a new one, and
   * the token already proves this is the device. What it can't prove is that
   * the device holds the vault key: that is what the voucher shows the
   * others (decisions §56). One for an epoch the account has left, or not
   * reached, is dropped, and a new key never keeps the old key's.
   */
  .put("/me/key", requireDevice, async (c) => {
    const body = await c.req
      .json<Partial<SetDeviceKeyRequest>>()
      .catch(() => ({}) as Partial<SetDeviceKeyRequest>);
    if (
      typeof body.publicKey !== "string" ||
      !PUBLIC_KEY_PATTERN.test(body.publicKey)
    ) {
      throw new HTTPException(400, {
        message: "publicKey must be a raw P-256 point in base64url",
      });
    }
    const { voucher = null, epoch = null } = body;
    if (voucher !== null && (typeof voucher !== "string" || !KEY_VOUCHER_PATTERN.test(voucher) || !Number.isSafeInteger(epoch))) {
      throw new HTTPException(400, { message: "voucher must be an m1 voucher, with the epoch it is for" });
    }
    await c.env.DB.prepare(
      `UPDATE devices SET
         key_voucher = CASE
           WHEN ?2 IS NOT NULL AND ?3 = (SELECT key_epoch FROM users WHERE id = devices.user_id) THEN ?2
           WHEN public_key = ?1 THEN key_voucher
         END,
         public_key = ?1
       WHERE id = ?4`,
    )
      .bind(body.publicKey, voucher, epoch, c.var.device.deviceId)
      .run();
    return c.json({ ok: true });
  })

  .get("/", requireDevice, async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM devices
        WHERE user_id = ? AND revoked_at IS NULL
        ORDER BY created_at ASC`,
    )
      .bind(c.var.device.userId)
      .all<DeviceRow>();

    const online = new Set(
      await c.env.SYNC.getByName(c.var.device.userId).connected(),
    );

    return c.json<{ devices: Device[] }>({
      devices: results.map((row) => ({
        ...toDevice(row),
        online: online.has(row.id),
      })),
    });
  })

  /**
   * Revoke this device: `clipsync logout`, the web UI's "Unpair", and a
   * device that enrolled and then could not unlock the vault. Forgetting the
   * token locally is not enough -- the server would keep listing the device
   * and a re-key would keep sealing the vault key to it. Registered before
   * `/:id`, which refuses a device's own id.
   */
  .delete("/me", requireDevice, async (c) => {
    const { deviceId, userId } = c.var.device;
    await c.env.DB.batch([
      c.env.DB.prepare(
        "UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      ).bind(Date.now(), deviceId),
      c.env.DB.prepare("DELETE FROM sealed_vault_keys WHERE device_id = ?").bind(
        deviceId,
      ),
    ]);
    try {
      await c.env.SYNC.getByName(userId).disconnect(deviceId);
    } catch (error) {
      console.error({ msg: "disconnect on self-revoke failed", deviceId, error });
    }
    return c.json({ ok: true });
  })

  /**
   * Rename one of this account's devices, this one included. The name is
   * metadata the server already holds in the clear, never part of a clip.
   */
  .patch("/:id", requireDevice, async (c) => {
    const body = await c.req.json<Partial<RenameDeviceRequest>>().catch(() => ({}) as Partial<RenameDeviceRequest>);
    const name = assertDeviceName(body.name);
    const res = await c.env.DB.prepare(
      "UPDATE devices SET name = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
    )
      .bind(name, c.req.param("id"), c.var.device.userId)
      .run();
    if (!res.meta.changes) throw new HTTPException(404, { message: "device not found" });
    return c.json({ ok: true, name });
  })

  /**
   * Revoke a lost device. Its token stops resolving immediately. It takes the
   * passphrase's proof, so that whoever has only a device's token can't sign
   * the owner's other devices out, and the ones left are told (decisions §65).
   */
  .delete("/:id", requireDevice, passphraseLimit, async (c) => {
    const id = c.req.param("id");
    const { deviceId, deviceName, userId } = c.var.device;
    if (id === deviceId) {
      throw new HTTPException(400, {
        message: "a device cannot revoke itself",
      });
    }
    const body = await c.req.json<Partial<RevokeDeviceRequest> | null>().catch(() => null);
    const user = await c.env.DB.prepare("SELECT id, auth_hash FROM users WHERE id = ?").bind(userId).first<Pick<UserRow, "id" | "auth_hash">>();
    // Without one there is nothing to compare a proof with (decisions §65).
    if (user?.auth_hash) {
      const proof = body?.authProof;
      if (typeof proof !== "string" || !proof) {
        throw new HTTPException(403, {
          message: "revoking another device needs your passphrase -- do it in the web app's settings, or update this client",
        });
      }
      if (!(await provesPassphrase(c.env, user, proof))) {
        throw new HTTPException(403, { message: "that is not this account's passphrase" });
      }
    }

    const [res] = await c.env.DB.batch<{ name: string }>([
      c.env.DB.prepare(
        `UPDATE devices SET revoked_at = ?
          WHERE id = ? AND user_id = ? AND revoked_at IS NULL RETURNING name`,
      ).bind(Date.now(), id, userId),
      // Its copy of the current vault key goes too. It could not fetch it
      // without a token anyway; this keeps the table to devices that can.
      c.env.DB.prepare(
        `DELETE FROM sealed_vault_keys WHERE device_id = ?
           AND device_id IN (SELECT id FROM devices WHERE user_id = ?)`,
      ).bind(id, userId),
    ]);
    const revoked = res?.results[0];
    if (!revoked) {
      throw new HTTPException(404, { message: "device not found" });
    }

    // The token no longer resolves, but a socket opened before this moment
    // would keep receiving clips. Awaited rather than deferred, so "revoked"
    // in the response means the device has actually been cut off. The others
    // are told after it, so it never hears of itself.
    const room = c.env.SYNC.getByName(userId);
    try {
      await room.disconnect(id);
      await room.broadcast({
        version: 1,
        eventId: crypto.randomUUID(),
        origin: deviceId,
        timestamp: Date.now(),
        type: "device.revoked",
        deviceId: id,
        deviceName: revoked.name,
        byName: deviceName,
      });
    } catch (error) {
      console.error({ msg: "disconnect on revoke failed", deviceId: id, error });
    }
    return c.json({ ok: true });
  });

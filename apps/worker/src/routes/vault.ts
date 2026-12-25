/**
 * The account's wrapped vault key.
 *
 * Opaque to the server in both directions: it is handed out to any
 * authenticated device, because a device that can read the clipboard can
 * already read everything the key protects. What the server cannot do is open
 * it.
 *
 * Replacing it is another matter. Any device holding the vault key could wrap
 * it under a passphrase of its own, and devices joined by link or invite hold
 * the vault key without knowing the passphrase. So once a key is set, a new
 * one is accepted only with proof of the current passphrase: an HKDF branch
 * off the passphrase (see openVault in @clipsync/crypto) whose SHA-256 the
 * server keeps in users.auth_hash. Storing that hash gives the server no new
 * oracle: the wrapped key already tests a passphrase guess at the same cost.
 * at-rest.ts protects both in the database (decisions §64).
 */

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  STALE_EPOCH_ERROR,
  type ApiError,
  type ClaimVaultAuthRequest,
  type ClaimVaultAuthResponse,
  type PutVaultKeyRequest,
  type RotateVaultRequest,
  type RotateVaultResponse,
  type SealedVaultKeyResponse,
  type VaultKeyResponse,
} from "@clipsync/protocol";
import { requireDevice, type AuthVars } from "../auth";
import { passphraseLimit } from "../limits";
import { forStorage, storedHashes } from "../at-rest";
import { assertKdf, getUserById, KEY_VOUCHER_PATTERN, WRAPPED_KEY_PATTERN } from "../db";
import { sha256 } from "../ids";

/**
 * `k2.<iv>.<ciphertext>` (or `k1.`) and `d2.<pub>.<iv>.<ciphertext>` -- a generous
 * ceiling; the real ones are about 90 and 180 characters.
 */
const MAX_WRAPPED_LENGTH = 512;

/** One per device. Far above anyone's device count; bounds the batch. */
const MAX_SEALED_KEYS = 64;

/**
 * How many re-keys' copies a device can catch up on. One that missed more is
 * enrolled again, like one that was left out.
 */
const KEPT_EPOCHS = 16;

/** SHA-256, base64url: 43 characters. */
const AUTH_HASH = /^[A-Za-z0-9_-]{43}$/;

function assertAuthHash(value: unknown): string {
  if (typeof value !== "string" || !AUTH_HASH.test(value)) {
    throw new HTTPException(400, {
      message: "authHash must be a base64url SHA-256",
    });
  }
  return value;
}

export const vaultRoutes = new Hono<{ Bindings: Env; Variables: AuthVars }>()

  .use("*", requireDevice)

  .get("/key", async (c) => {
    const user = await getUserById(c.env, c.var.device.userId);
    if (!user) throw new HTTPException(500, { message: "account missing" });
    return c.json<VaultKeyResponse>({
      kdfSalt: user.kdf_salt,
      kdf: user.kdf,
      wrappedVaultKey: user.wrapped_vault_key,
      keyEpoch: user.key_epoch,
    });
  })

  /**
   * This device's sealed copy of the current vault key, if a re-key made one,
   * and those of the re-keys before it: a "d2." copy opens only with the key
   * it replaced, so a device that missed some takes them in turn.
   */
  .get("/sealed", async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT u.key_epoch AS current, s.epoch AS epoch, s.sealed AS sealed
         FROM users u
         LEFT JOIN sealed_vault_keys s
           ON s.device_id = ? AND s.epoch <= u.key_epoch
        WHERE u.id = ?
        ORDER BY s.epoch`,
    )
      .bind(c.var.device.deviceId, c.var.device.userId)
      .all<{ current: number; epoch: number | null; sealed: string | null }>();
    if (!results[0]) throw new HTTPException(500, { message: "account missing" });
    const epoch = results[0].current;
    const copies = results.flatMap((row) =>
      row.epoch !== null && row.sealed !== null ? [{ epoch: row.epoch, sealed: row.sealed }] : [],
    );
    return c.json<SealedVaultKeyResponse>({
      epoch,
      sealed: copies.find((copy) => copy.epoch === epoch)?.sealed ?? null,
      earlier: copies.filter((copy) => copy.epoch < epoch),
    });
  })

  /**
   * A browser has stored the keys in its sealed copies, up to this epoch, and
   * wants none left for a script in its page to open (decisions §20). A re-key
   * since then has made a newer copy, which stays.
   */
  .delete("/sealed", async (c) => {
    const through = c.req.query("through") ?? "";
    if (!/^\d{1,9}$/.test(through)) {
      throw new HTTPException(400, { message: "through must be the epoch of the newest key you hold" });
    }
    await c.env.DB.prepare("DELETE FROM sealed_vault_keys WHERE device_id = ? AND epoch <= ?")
      .bind(c.var.device.deviceId, Number(through))
      .run();
    return c.json({ ok: true });
  })

  /**
   * Re-key: move the account to a fresh vault key.
   *
   * Needs the current passphrase's proof, like a passphrase change, because
   * it replaces the wrapped key. Everything happens in one D1 batch -- a
   * transaction -- with the epoch bump guarded by both the expected epoch and
   * the proof, and every other statement guarded on the bump having happened.
   * So a wrong proof or a lost race writes nothing at all.
   */
  .post("/rotate", passphraseLimit, async (c) => {
    const body = await c.req
      .json<Partial<RotateVaultRequest>>()
      .catch(() => ({}) as Partial<RotateVaultRequest>);

    const fromEpoch = body.fromEpoch;
    if (typeof fromEpoch !== "number" || !Number.isInteger(fromEpoch) || fromEpoch < 0) {
      throw new HTTPException(400, { message: "fromEpoch must be the current epoch" });
    }
    if (typeof body.authProof !== "string" || !body.authProof) {
      throw new HTTPException(403, {
        message: "re-keying requires the current passphrase",
      });
    }
    const authHash = assertAuthHash(body.authHash);
    const wrapped = body.wrappedVaultKey;
    if (
      typeof wrapped !== "string" ||
      !WRAPPED_KEY_PATTERN.test(wrapped) ||
      wrapped.length > MAX_WRAPPED_LENGTH
    ) {
      throw new HTTPException(400, { message: "wrappedVaultKey must be a k1 or k2 envelope" });
    }
    const sealedKeys = Array.isArray(body.sealedKeys) ? body.sealedKeys : null;
    if (!sealedKeys || sealedKeys.length > MAX_SEALED_KEYS) {
      throw new HTTPException(400, { message: "sealedKeys must be a list of devices" });
    }

    const userId = c.var.device.userId;
    const [activeRead, recoveryRead] = await c.env.DB.batch([
      c.env.DB.prepare("SELECT id FROM devices WHERE user_id = ? AND revoked_at IS NULL").bind(userId),
      c.env.DB.prepare("SELECT recovery_public_key FROM users WHERE id = ?").bind(userId),
    ]);
    const active = (activeRead?.results ?? []) as { id: string }[];
    const activeIds = new Set(active.map((d) => d.id));

    // An account with a recovery key gets the new vault key sealed to it too
    // (decisions §48), or the recovery key would open nothing after this.
    const hasRecovery = Boolean((recoveryRead?.results[0] as { recovery_public_key: string | null } | undefined)?.recovery_public_key);
    const recoverySealed = body.recoverySealed;
    if (hasRecovery) {
      if (typeof recoverySealed !== "string" || !recoverySealed.startsWith("d1.") || recoverySealed.length > MAX_WRAPPED_LENGTH) {
        throw new HTTPException(400, {
          message:
            "this account has a recovery key, and the re-key must seal the new vault key to it -- " +
            "update this client (it predates recovery keys)",
        });
      }
    }

    const recoveryVoucher = body.recoveryVoucher ?? null;
    if (recoveryVoucher !== null && (typeof recoveryVoucher !== "string" || !KEY_VOUCHER_PATTERN.test(recoveryVoucher))) {
      throw new HTTPException(400, { message: "recoveryVoucher must be an m1 voucher" });
    }

    // Devices refuse a "d1." copy (decisions §60), so a client that still
    // makes them would cut every other device off.
    if (sealedKeys.some((entry) => typeof entry?.sealed === "string" && entry.sealed.startsWith("d1."))) {
      throw new HTTPException(400, {
        message: "this client is too old to re-key, and nothing was changed -- update this client, or re-key from the web app",
      });
    }

    const vouchers: Record<string, string> = {};
    const sealedFor = new Set<string>();
    for (const entry of sealedKeys) {
      if (
        !entry ||
        typeof entry.deviceId !== "string" ||
        !activeIds.has(entry.deviceId) ||
        sealedFor.has(entry.deviceId) ||
        typeof entry.sealed !== "string" ||
        !entry.sealed.startsWith("d2.") ||
        entry.sealed.length > MAX_WRAPPED_LENGTH
      ) {
        throw new HTTPException(400, {
          message: "each sealed key must be a d2 envelope for a distinct active device",
        });
      }
      sealedFor.add(entry.deviceId);
      if (entry.voucher === undefined) continue;
      if (typeof entry.voucher !== "string" || !KEY_VOUCHER_PATTERN.test(entry.voucher)) {
        throw new HTTPException(400, { message: "each voucher must be an m1 voucher" });
      }
      vouchers[entry.deviceId] = entry.voucher;
    }

    const store = await forStorage(c.env, userId, wrapped, authHash);
    const proven = await storedHashes(c.env, userId, await sha256(body.authProof));
    const toEpoch = fromEpoch + 1;
    const now = Date.now();
    const bumped = "(SELECT key_epoch FROM users WHERE id = ?) = ?";
    let results: D1Result[];
    try {
      results = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE users SET key_epoch = ?, wrapped_vault_key = ?, auth_hash = ?
            WHERE id = ? AND key_epoch = ? AND auth_hash IN (?, ?)`,
        ).bind(toEpoch, store.wrapped, store.authHash, userId, fromEpoch, ...proven),
        ...sealedKeys.map((entry) =>
          c.env.DB.prepare(
            `INSERT INTO sealed_vault_keys (device_id, epoch, sealed, created_at)
             SELECT ?, ?, ?, ? WHERE ${bumped}`,
          ).bind(entry.deviceId, toEpoch, entry.sealed, now, userId, toEpoch),
        ),
        ...(hasRecovery
          ? [
              c.env.DB.prepare(
                `UPDATE users SET recovery_sealed = ?, recovery_epoch = ?, recovery_voucher = ?
                  WHERE id = ? AND recovery_public_key IS NOT NULL AND ${bumped}`,
              ).bind(recoverySealed, toEpoch, recoveryVoucher, userId, userId, toEpoch),
            ]
          : []),
        // Vouchers are per epoch, so the old ones go: each device has the
        // re-key's, or none until it publishes its own (decisions §56).
        c.env.DB.prepare(
          `UPDATE devices SET key_voucher = (SELECT value FROM json_each(?) WHERE key = devices.id)
            WHERE user_id = ? AND ${bumped}`,
        ).bind(JSON.stringify(vouchers), userId, userId, toEpoch),
        // A device that is offline may still need the last few.
        c.env.DB.prepare(
          `DELETE FROM sealed_vault_keys
            WHERE epoch <= ? AND device_id IN (SELECT id FROM devices WHERE user_id = ?)
              AND ${bumped}`,
        ).bind(toEpoch - KEPT_EPOCHS, userId, userId, toEpoch),
      ]);
    } catch {
      // A concurrent re-key to the same epoch collides on the primary key and
      // rolls this batch back. Report it as the race it is.
      results = [];
    }

    if (!results[0]?.meta.changes) {
      const user = await getUserById(c.env, c.var.device.userId);
      if (user && user.key_epoch !== fromEpoch) {
        return c.json<ApiError>(
          {
            error: STALE_EPOCH_ERROR,
            message: `the vault is at epoch ${user.key_epoch}, not ${fromEpoch} -- it was re-keyed meanwhile`,
          },
          409,
        );
      }
      throw new HTTPException(403, { message: "that is not the current passphrase" });
    }

    c.executionCtx.waitUntil(
      (async () => {
        try {
          await c.env.SYNC.getByName(userId).broadcast({
            version: 1,
            eventId: crypto.randomUUID(),
            origin: c.var.device.deviceId,
            timestamp: now,
            type: "vault.rotated",
            epoch: toEpoch,
          });
        } catch (error) {
          console.error({ msg: "rotate fanout failed", error });
        }
      })(),
    );

    return c.json<RotateVaultResponse>({
      epoch: toEpoch,
      unsealed: [...activeIds].filter((id) => !sealedFor.has(id)),
    });
  })

  /**
   * Write the wrapped key.
   *
   * The first write -- a new account, or one migrating from the pre-vault-key
   * scheme -- has nothing to prove against and sets the proof hash alongside.
   * Every later write is a passphrase change and must carry the current
   * passphrase's proof. Both are single conditional UPDATEs, so a wrong proof
   * and a lost race look the same: nothing written.
   */
  .put("/key", passphraseLimit, async (c) => {
    const body = await c.req
      .json<Partial<PutVaultKeyRequest>>()
      .catch(() => ({}) as Partial<PutVaultKeyRequest>);

    const wrapped = body.wrappedVaultKey;
    if (
      typeof wrapped !== "string" ||
      !WRAPPED_KEY_PATTERN.test(wrapped) ||
      wrapped.length > MAX_WRAPPED_LENGTH
    ) {
      throw new HTTPException(400, {
        message: "wrappedVaultKey must be a k1 or k2 envelope",
      });
    }
    const authHash = assertAuthHash(body.authHash);
    const kdf = assertKdf(body.kdf);
    const userId = c.var.device.userId;

    const store = await forStorage(c.env, userId, wrapped, authHash);
    const first = await c.env.DB.prepare(
      `UPDATE users SET wrapped_vault_key = ?, auth_hash = ?, kdf = ?
        WHERE id = ? AND wrapped_vault_key IS NULL`,
    )
      .bind(store.wrapped, store.authHash, kdf, userId)
      .run();
    if (first.meta.changes) return c.json({ ok: true });

    if (typeof body.authProof !== "string" || !body.authProof) {
      throw new HTTPException(403, {
        message: "replacing the vault key requires the current passphrase",
      });
    }

    const epoch = body.keyEpoch;
    if (epoch !== undefined && !Number.isSafeInteger(epoch)) {
      throw new HTTPException(400, { message: "keyEpoch must be an integer" });
    }
    const rotated = await c.env.DB.prepare(
      `UPDATE users SET wrapped_vault_key = ?, auth_hash = ?, kdf = ?
        WHERE id = ? AND auth_hash IN (?, ?) AND (?7 IS NULL OR key_epoch = ?7)`,
    )
      .bind(store.wrapped, store.authHash, kdf, userId, ...(await storedHashes(c.env, userId, await sha256(body.authProof))), epoch ?? null)
      .run();
    if (!rotated.meta.changes) {
      const user = await getUserById(c.env, c.var.device.userId);
      if (epoch !== undefined && user && user.key_epoch !== epoch) {
        return c.json<ApiError>(
          {
            error: STALE_EPOCH_ERROR,
            message: `the vault was re-keyed (now epoch ${user.key_epoch}) -- nothing was changed`,
          },
          409,
        );
      }
      throw new HTTPException(403, {
        message: "that is not the current passphrase",
      });
    }

    return c.json({ ok: true });
  })

  /**
   * Register the passphrase proof on an account that predates it.
   *
   * Trust on first use: the server cannot check a proof it has never seen, so
   * the first claim wins. Clients claim on every passphrase unlock, which
   * closes the window at the owner's next unlock -- and a claim that finds a
   * different hash already registered is how the owner learns someone beat
   * them to it.
   */
  .post("/auth", passphraseLimit, async (c) => {
    const body = await c.req
      .json<Partial<ClaimVaultAuthRequest>>()
      .catch(() => ({}) as Partial<ClaimVaultAuthRequest>);
    const authHash = assertAuthHash(body.authHash);
    const userId = c.var.device.userId;

    const hashes = await storedHashes(c.env, userId, authHash);
    const claimed = await c.env.DB.prepare(
      `UPDATE users SET auth_hash = ?
        WHERE id = ? AND auth_hash IS NULL AND wrapped_vault_key IS NOT NULL`,
    )
      .bind(hashes[0], userId)
      .run();
    if (claimed.meta.changes) {
      return c.json<ClaimVaultAuthResponse>({ claimed: true });
    }

    const row = await c.env.DB.prepare(
      "SELECT auth_hash, wrapped_vault_key FROM users WHERE id = ?",
    )
      .bind(userId)
      .first<{ auth_hash: string | null; wrapped_vault_key: string | null }>();

    if (row?.auth_hash && hashes.includes(row.auth_hash)) {
      return c.json<ClaimVaultAuthResponse>({ claimed: false });
    }
    throw new HTTPException(409, {
      message: row?.wrapped_vault_key
        ? "a different passphrase is already registered for this account"
        : "the account has no vault key yet",
    });
  });

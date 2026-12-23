/**
 * Account bootstrap.
 *
 * This deployment serves exactly one person, so there is no signup flow: the
 * first device proves itself with ADMIN_SECRET (a Wrangler secret) and every
 * later device is added by pairing code. No email, no OAuth app, no password
 * database.
 */

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { randomSalt } from "@clipsync/crypto";
import type {
  BootstrapRequest,
  Credentials,
  Platform,
  WhoAmI,
} from "@clipsync/protocol";
import { requireDevice, type AuthVars } from "../auth";
import { rateLimit } from "../limits";
import { adminUser, getUserById } from "../db";
import { newId, newToken, sha256, timingSafeEqual } from "../ids";

const PLATFORMS: Platform[] = ["linux", "macos", "windows", "web", "other"];

export function assertPlatform(value: unknown): Platform {
  return PLATFORMS.includes(value as Platform) ? (value as Platform) : "other";
}

/** Controls, and marks that reverse the text after them: no name needs one. */
const UNPRINTABLE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

export function assertDeviceName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 64) {
    throw new HTTPException(400, {
      message: "deviceName must be 1-64 characters",
    });
  }
  if (UNPRINTABLE.test(name)) {
    throw new HTTPException(400, { message: "deviceName must be plain text on one line" });
  }
  return name;
}

/** SQL: whether the plan of the account bound as ?2 has room for one more device. */
export const ROOM_FOR_DEVICE = `(
  (SELECT p.max_devices FROM users u JOIN plans p ON p.name = u.plan WHERE u.id = ?2) IS NULL
  OR (SELECT COUNT(*) FROM devices WHERE user_id = ?2 AND revoked_at IS NULL)
     < (SELECT p.max_devices FROM users u JOIN plans p ON p.name = u.plan WHERE u.id = ?2))`;

export const noRoom = () =>
  new HTTPException(403, {
    message: "this account's plan has no room for another device -- revoke one first (clipsync devices --revoke)",
  });

/** Issue a device row plus its one-time token. */
export async function createDevice(
  db: D1Database,
  userId: string,
  name: string,
  platform: Platform,
): Promise<{ deviceId: string; token: string }> {
  const deviceId = newId("dev");
  const token = newToken();
  // Conditional on the plan's device limit, counted in the same statement,
  // so two devices enrolling at once cannot both take the last place.
  const inserted = await db
    .prepare(
      `INSERT INTO devices (id, user_id, name, platform, token_hash, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE ${ROOM_FOR_DEVICE}`,
    )
    .bind(deviceId, userId, name, platform, await sha256(token), Date.now())
    .run();
  if (!inserted.meta.changes) throw noRoom();
  return { deviceId, token };
}

export const authRoutes = new Hono<{ Bindings: Env; Variables: AuthVars }>()

  /**
   * Create the account if it does not exist and enrol the calling device.
   * Repeatable: run it again on a machine that lost its token.
   */
  .post("/bootstrap", rateLimit("STRICT_LIMIT", "bootstrap"), async (c) => {
    const expected = c.env.ADMIN_SECRET;
    if (!expected) {
      throw new HTTPException(503, {
        message:
          "ADMIN_SECRET is not configured -- run `wrangler secret put ADMIN_SECRET`",
      });
    }

    const body = await c.req.json<BootstrapRequest>().catch(() => null);
    if (!body || typeof body.adminSecret !== "string") {
      throw new HTTPException(400, { message: "adminSecret is required" });
    }
    if (!timingSafeEqual(body.adminSecret, expected)) {
      throw new HTTPException(403, { message: "bad admin secret" });
    }

    const name = assertDeviceName(body.deviceName);
    const platform = assertPlatform(body.platform);

    let user = await adminUser(c.env);
    const createdAccount = !user;
    if (!user) {
      // Generated once, never rotated: rotating it would orphan every clip
      // already encrypted under the old derivation. OR IGNORE: the unique
      // index on admin lets one of two racing bootstraps make the account,
      // and both then enrol into it.
      await c.env.DB.prepare(
        "INSERT OR IGNORE INTO users (id, kdf_salt, created_at, admin) VALUES (?, ?, ?, 1)",
      )
        .bind(newId("usr"), randomSalt(), Date.now())
        .run();
      user = await adminUser(c.env);
      if (!user) throw new HTTPException(500, { message: "could not create the account" });
    }

    const { deviceId, token } = await createDevice(
      c.env.DB,
      user.id,
      name,
      platform,
    );

    return c.json<Credentials>({
      userId: user.id,
      deviceId,
      token,
      kdfSalt: user.kdf_salt,
      kdf: user.kdf,
      wrappedVaultKey: user.wrapped_vault_key,
      createdAccount,
      keyEpoch: user.key_epoch,
    });
  })

  .get("/me", requireDevice, async (c) => {
    const device = c.var.device;
    const user = await getUserById(c.env, device.userId);
    if (!user) throw new HTTPException(500, { message: "account missing" });

    return c.json<WhoAmI>({
      userId: device.userId,
      email: user.email ?? null,
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      platform: assertPlatform(device.platform),
      kdfSalt: user.kdf_salt,
      kdf: user.kdf,
      wrappedVaultKey: user.wrapped_vault_key,
      keyEpoch: user.key_epoch,
    });
  });

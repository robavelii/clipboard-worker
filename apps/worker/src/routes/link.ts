/**
 * Device linking.
 *
 * Replaces "read a code aloud, then type the passphrase again" with "scan a
 * QR, confirm a fingerprint". The server is a relay: it carries two public
 * keys and one ciphertext, and can open none of it.
 *
 * Three actors, so three endpoints plus a claim:
 *   request  -- joining device publishes its ephemeral public key
 *   get      -- approving device reads it back to show a fingerprint
 *   approve  -- approving device returns a sealed secret
 *   claim    -- joining device collects it, exactly once, and is enrolled
 */

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type {
  LinkApproveRequest,
  LinkClaimResponse,
  LinkRequest,
  LinkRequestResponse,
  LinkStatusResponse,
} from "@clipsync/protocol";
import { requireDevice, type AuthVars } from "../auth";
import { clientAddress, rateLimit } from "../limits";
import { openUser } from "../at-rest";
import type { UserRow } from "../db";
import { newId, newToken, sha256 } from "../ids";
import { expireLinkRequests } from "../purge";
import { assertDeviceName, assertPlatform, createDevice, noRoom, ROOM_FOR_DEVICE } from "./auth";

const LINK_TTL_MS = 10 * 60 * 1000;

/**
 * Flood guards: this endpoint is necessarily unauthenticated. Capped per
 * address so one client cannot block linking for everyone, with a generous
 * global ceiling to bound the table.
 */
const MAX_PENDING_PER_ADDRESS = 3;
const MAX_PENDING_TOTAL = 500;

/** Raw P-256 point is 65 bytes -> 87 base64url characters. */
const PUBLIC_KEY_LENGTH = 87;

interface LinkRow {
  id: string;
  public_key: string;
  device_name: string;
  platform: string;
  created_at: number;
  expires_at: number;
  approved_at: number | null;
  approver_public_key: string | null;
  wrapped_secret: string | null;
  approved_by: string | null;
  approved_epoch: number | null;
}

function assertPublicKey(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length !== PUBLIC_KEY_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new HTTPException(400, {
      message: "publicKey must be a raw P-256 point in base64url",
    });
  }
  return value;
}

export const linkRoutes = new Hono<{ Bindings: Env; Variables: AuthVars }>()

  /** Joining device: publish an ephemeral public key, get a pickup token. */
  .post("/request", rateLimit("UNAUTH_LIMIT", "link-request"), async (c) => {
    const body = await c.req.json<LinkRequest>().catch(() => null);
    if (!body) throw new HTTPException(400, { message: "body required" });

    const publicKey = assertPublicKey(body.publicKey);
    const deviceName = assertDeviceName(body.deviceName);
    const platform = assertPlatform(body.platform);
    const now = Date.now();

    await expireLinkRequests(c.env.DB, now).run();

    // Hashed: the address is only ever compared, never needed back.
    const requester = await sha256(clientAddress(c.req) ?? "local");
    const pending = await c.env.DB.prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(requester = ?), 0) AS mine
         FROM link_requests WHERE approved_at IS NULL`,
    )
      .bind(requester)
      .first<{ total: number; mine: number }>();

    if (
      (pending?.mine ?? 0) >= MAX_PENDING_PER_ADDRESS ||
      (pending?.total ?? 0) >= MAX_PENDING_TOTAL
    ) {
      throw new HTTPException(429, {
        message: "too many pending link requests -- try again shortly",
      });
    }

    const id = newId("link");
    const pickupToken = newToken();
    const expiresAt = now + LINK_TTL_MS;

    await c.env.DB.prepare(
      `INSERT INTO link_requests
         (id, public_key, device_name, platform, pickup_hash, created_at, expires_at, requester)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        publicKey,
        deviceName,
        platform,
        await sha256(pickupToken),
        now,
        expiresAt,
        requester,
      )
      .run();

    return c.json<LinkRequestResponse>({ linkId: id, pickupToken, expiresAt });
  })

  /**
   * Approving device: read back the key it is about to seal to.
   *
   * The response is what the approver shows a fingerprint of. If the server
   * lied here, that fingerprint will not match the one on the joining device's
   * screen, which is the entire point of showing it.
   */
  .get("/:id", requireDevice, async (c) => {
    const row = await c.env.DB.prepare(
      "SELECT * FROM link_requests WHERE id = ? AND expires_at > ?",
    )
      .bind(c.req.param("id"), Date.now())
      .first<LinkRow>();

    if (!row) {
      throw new HTTPException(404, {
        message: "link request not found or expired",
      });
    }
    if (row.approved_at) {
      throw new HTTPException(409, { message: "already approved" });
    }

    return c.json<LinkStatusResponse>({
      linkId: row.id,
      publicKey: row.public_key,
      deviceName: row.device_name,
      platform: assertPlatform(row.platform),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    });
  })

  /**
   * Approving device: hand back the sealed secret. The device itself is made
   * when it collects (decisions §61), so nothing here works as a token.
   */
  .post("/:id/approve", requireDevice, async (c) => {
    const body = await c.req.json<LinkApproveRequest>().catch(() => null);
    if (
      !body ||
      typeof body.wrappedSecret !== "string" ||
      !body.wrappedSecret
    ) {
      throw new HTTPException(400, { message: "wrappedSecret is required" });
    }
    const approverPublicKey = assertPublicKey(body.approverPublicKey);

    // One statement, so of two approvals one lands. A plan with no room leaves
    // the request as it was, to approve again once there is some.
    const { deviceId, userId } = c.var.device;
    const now = Date.now();
    const approved = await c.env.DB.prepare(
      `UPDATE link_requests
          SET approved_at = ?1, approver_public_key = ?3, wrapped_secret = ?4, approved_by = ?5,
              approved_epoch = (SELECT key_epoch FROM users WHERE id = ?2)
        WHERE id = ?6 AND approved_at IS NULL AND expires_at > ?1 AND ${ROOM_FOR_DEVICE}
        RETURNING device_name`,
    )
      .bind(now, userId, approverPublicKey, body.wrappedSecret, deviceId, c.req.param("id"))
      .first<{ device_name: string }>();

    if (!approved) {
      const waiting = await c.env.DB.prepare(
        "SELECT 1 FROM link_requests WHERE id = ? AND approved_at IS NULL AND expires_at > ?",
      )
        .bind(c.req.param("id"), now)
        .first();
      if (waiting) throw noRoom();
      throw new HTTPException(404, {
        message: "link request not found, expired or already approved",
      });
    }

    return c.json({ ok: true, deviceName: approved.device_name });
  })

  /**
   * Joining device: collect the result and be enrolled. Unauthenticated by
   * necessity -- the device has no token yet -- so the pickup token is the
   * credential, and the read deletes the row.
   */
  .post("/:id/claim", async (c) => {
    const body = await c.req
      .json<{ pickupToken?: string }>()
      .catch(() => ({}) as { pickupToken?: string });

    if (!body.pickupToken) {
      throw new HTTPException(400, { message: "pickupToken is required" });
    }

    const id = c.req.param("id");
    const pickupHash = await sha256(body.pickupToken);
    const now = Date.now();

    // Single use: the delete is the claim, so two racing claims cannot both
    // enrol a device.
    const row = await c.env.DB.prepare(
      `DELETE FROM link_requests
        WHERE id = ? AND pickup_hash = ? AND expires_at > ? AND approved_at IS NOT NULL
        RETURNING *`,
    )
      .bind(id, pickupHash, now)
      .first<LinkRow>();

    if (!row) {
      const waiting = await c.env.DB.prepare(
        "SELECT 1 FROM link_requests WHERE id = ? AND pickup_hash = ? AND expires_at > ?",
      )
        .bind(id, pickupHash, now)
        .first();
      if (waiting) return c.json<LinkClaimResponse>({ status: "pending" }, 202);
      throw new HTTPException(404, {
        message: "link request not found or expired",
      });
    }

    // Until now no list showed this device, so revoking the approver or
    // re-keying could not have dealt with it. Either one voids the approval.
    const approver = await c.env.DB.prepare(
      `SELECT u.* FROM devices d JOIN users u ON u.id = d.user_id
        WHERE d.id = ? AND d.revoked_at IS NULL AND u.key_epoch = ?`,
    )
      .bind(row.approved_by, row.approved_epoch)
      .first<UserRow>();
    if (!approver) {
      throw new HTTPException(409, {
        message:
          "that approval no longer stands: the device that gave it was signed out, or the vault was re-keyed -- start a new link",
      });
    }
    const user = await openUser(c.env, approver);
    const { deviceId, token } = await createDevice(c.env.DB, user.id, row.device_name, assertPlatform(row.platform));

    return c.json<LinkClaimResponse>({
      status: "approved",
      approverPublicKey: row.approver_public_key!,
      wrappedSecret: row.wrapped_secret!,
      credentials: {
        userId: user.id,
        deviceId,
        token,
        kdfSalt: user.kdf_salt,
        kdf: user.kdf,
        wrappedVaultKey: user.wrapped_vault_key,
        keyEpoch: user.key_epoch,
      },
    });
  });

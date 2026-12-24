/**
 * The calling device's account as a whole (decisions §46): exporting it,
 * and deleting it.
 *
 * Deleting needs more than the device token, so a stolen device cannot
 * erase an account: the passphrase's proof, or a code mailed to the
 * account's address (so a device that joined by link or invite, which has
 * the vault key but not the passphrase, can still do it).
 *
 * The export is the account as the server holds it: ciphertext, readable by
 * nobody without the vault key. `clipsync export` decrypts it on a device.
 */

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  STALE_EPOCH_ERROR,
  type AccountExport,
  type AccountPlan,
  type AdminPassphraseResetRequest,
  type ApiError,
  type DeleteAccountRequest,
  type SetEmailRequest,
} from "@clipsync/protocol";
import { requireDevice, type AuthVars } from "../auth";
import { forStorage, openUser, provesPassphrase } from "../at-rest";
import { assertKdf, toClip, toDevice, type ClipRow, type DeviceRow, type UserRow, WRAPPED_KEY_PATTERN } from "../db";
import { forgetSignIns } from "../signin-attempts";
import { sha256, timingSafeEqual } from "../ids";
import { deleteBlobs } from "../r2";
import { accountRecoveryRoutes } from "./recovery";
import { passphraseLimit, rateLimit } from "../limits";
import { storeCode } from "../mail-limit";
import { requireEmail, sixDigits } from "./signup";

const CODE_TTL_MS = 15 * 60 * 1000;
const CODE_ATTEMPTS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Each allows CODE_ATTEMPTS guesses, so this is what limits guessing. */
const DELETION_CODES_A_DAY = 5;
const RESEND_AFTER_MS = 60 * 1000;

/**
 * Remove an account and everything it holds. Its files' R2 objects go first,
 * while their ids can still be read; then the rows, in one batch: the user
 * row cascades to devices (and their sealed keys), clips, blobs, codes,
 * tickets, invites and usage. Approved link requests have no foreign key to
 * the account and can hold a sealed vault key, so they go by the device that
 * approved. Last, the sockets close: with the tokens already gone, nothing can
 * reconnect.
 */
export async function deleteAccount(env: Env, userId: string): Promise<void> {
  const [devices, blobs] = await env.DB.batch([
    env.DB.prepare("SELECT id FROM devices WHERE user_id = ?").bind(userId),
    env.DB.prepare("SELECT id FROM blobs WHERE user_id = ?").bind(userId),
  ]);
  const deviceIds = ((devices?.results ?? []) as { id: string }[]).map((d) => d.id);
  await deleteBlobs(env, ((blobs?.results ?? []) as { id: string }[]).map((b) => b.id));

  await env.DB.batch([
    env.DB.prepare("DELETE FROM link_requests WHERE approved_by IN (SELECT id FROM devices WHERE user_id = ?)").bind(userId),
    env.DB.prepare("DELETE FROM email_codes WHERE email = (SELECT email FROM users WHERE id = ?)").bind(userId),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ]);

  const room = env.SYNC.getByName(userId);
  for (const id of deviceIds) {
    await room.disconnect(id).catch((error: unknown) => console.error({ msg: "disconnect after deletion failed", error: String(error) }));
  }
}

export const accountRoutes = new Hono<{ Bindings: Env; Variables: AuthVars }>()

  .use("*", requireDevice)

  .route("/recovery", accountRecoveryRoutes)

  /**
   * A forgotten passphrase, reset by the server's operator from one of the
   * account's own devices (decisions §50). Both halves are required: the
   * admin secret alone has no vault key to wrap, and a device token alone
   * must never change the passphrase (§47). Guarded on the epoch, so a
   * device that missed a re-key cannot write an old key back.
   */
  .post("/passphrase-reset", rateLimit("STRICT_LIMIT", "passphrase-reset"), async (c) => {
    const body = await c.req.json<Partial<AdminPassphraseResetRequest>>().catch(() => ({}) as Partial<AdminPassphraseResetRequest>);
    if (!c.env.ADMIN_SECRET || typeof body.adminSecret !== "string" || !timingSafeEqual(body.adminSecret, c.env.ADMIN_SECRET)) {
      throw new HTTPException(403, { message: "bad admin secret" });
    }
    const wrapped = body.wrappedVaultKey;
    if (typeof wrapped !== "string" || !WRAPPED_KEY_PATTERN.test(wrapped) || wrapped.length > 512) {
      throw new HTTPException(400, { message: "wrappedVaultKey must be a k1 or k2 envelope" });
    }
    if (typeof body.authHash !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.authHash)) {
      throw new HTTPException(400, { message: "authHash must be a base64url SHA-256" });
    }
    if (typeof body.keyEpoch !== "number" || !Number.isSafeInteger(body.keyEpoch) || body.keyEpoch < 0) {
      throw new HTTPException(400, { message: "keyEpoch must be a whole number" });
    }
    const kdf = assertKdf(body.kdf);
    const { userId, deviceName } = c.var.device;
    const store = await forStorage(c.env, userId, wrapped, body.authHash);
    const reset = await c.env.DB.prepare(
      `UPDATE users SET wrapped_vault_key = ?, auth_hash = ?, kdf = ?
        WHERE id = ? AND key_epoch = ? RETURNING email`,
    )
      .bind(store.wrapped, store.authHash, kdf, userId, body.keyEpoch)
      .first<{ email: string | null }>();
    if (!reset) {
      return c.json<ApiError>(
        { error: STALE_EPOCH_ERROR, message: "this device is behind a re-key; restart it to pick up the current key, then try again" },
        409,
      );
    }
    if (reset.email) await forgetSignIns(c.env.DB, reset.email);

    if (c.env.MAILER && reset.email) {
      const mailer = c.env.MAILER;
      const to = reset.email;
      c.executionCtx.waitUntil(
        mailer
          .send({
            to,
            subject: "Your ClipSync passphrase was reset",
            text: [
              `The server's operator reset your account's passphrase from your device "${deviceName}".`,
              "Your clips and other devices are unchanged; use the new passphrase from now on.",
              "",
              "If this wasn't you, revoke the devices you don't recognise and re-key (clipsync rekey).",
            ].join("\n"),
          })
          .catch((error: unknown) => console.error({ msg: "passphrase reset notice failed", error: String(error) })),
      );
    }
    return c.json({ ok: true });
  })

  /** What this account's plan allows, read with the device; one query for the counts. */
  .get("/plan", async (c) => {
    const { plan, userId } = c.var.device;
    const row = await c.env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM devices WHERE user_id = ?1 AND revoked_at IS NULL) AS n,
              (SELECT COUNT(*) FROM clips WHERE user_id = ?1 AND pinned = 1) AS pins`,
    )
      .bind(userId)
      .first<{ n: number; pins: number }>();
    return c.json<AccountPlan>({
      name: plan.name,
      maxDevices: plan.maxDevices,
      devices: row?.n ?? 0,
      textTtlDays: plan.textTtlDays,
      fileTtlDays: plan.fileTtlDays,
      files: plan.files,
      storageBytes: plan.storageBytes,
      maxPins: plan.maxPins,
      pins: row?.pins ?? 0,
    });
  })

  /** Mail a code that confirms deleting this account, to its address. */
  .post("/deletion-code", async (c) => {
    const userId = c.var.device.userId;
    const user = await c.env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string | null }>();
    if (!user?.email) {
      throw new HTTPException(400, { message: "this account has no email address -- confirm with the passphrase instead" });
    }
    if (!c.env.MAILER) throw new HTTPException(503, { message: "this server has no mail set up -- confirm with the passphrase instead" });

    const code = sixDigits();
    const now = Date.now();
    const stored = await c.env.DB.prepare(
      `INSERT INTO deletion_codes (user_id, code_hash, sent_at, expires_at, attempts, day_start, sent_today)
       VALUES (?1, ?2, ?3, ?4, 0, ?3, 1)
       ON CONFLICT(user_id) DO UPDATE SET code_hash = ?2, sent_at = ?3, expires_at = ?4, attempts = 0,
              sent_today = CASE WHEN day_start > ?6 THEN sent_today + 1 ELSE 1 END,
              day_start = CASE WHEN day_start > ?6 THEN day_start ELSE ?3 END
        WHERE sent_at < ?5 AND (day_start <= ?6 OR sent_today < ?7)`,
    )
      .bind(userId, await sha256(code), now, now + CODE_TTL_MS, now - RESEND_AFTER_MS, now - DAY_MS, DELETION_CODES_A_DAY)
      .run();
    if (!stored.meta.changes) {
      const spent = await c.env.DB.prepare("SELECT 1 FROM deletion_codes WHERE user_id = ? AND day_start > ? AND sent_today >= ?")
        .bind(userId, now - DAY_MS, DELETION_CODES_A_DAY)
        .first();
      if (spent) throw new HTTPException(429, { message: "no more codes today -- confirm with the passphrase instead, or try again tomorrow" });
    }
    if (stored.meta.changes) {
      await c.env.MAILER.send({
        to: user.email,
        subject: `Delete your ClipSync account: ${code}`,
        text: [
          `Someone, from your device "${c.var.device.deviceName}", asked to delete your ClipSync account.`,
          "",
          `If it was you, the code is ${code}. It works once, for 15 minutes.`,
          "Deleting removes every clip, file and device in the account, for good.",
          "If it wasn't you, ignore this email: nothing is deleted without the code.",
        ].join("\n"),
      });
    }
    return c.json({ ok: true }, 202);
  })

  /** Delete this account, given the passphrase's proof or the mailed code. */
  .delete("/", passphraseLimit, async (c) => {
    const userId = c.var.device.userId;
    const body = await c.req.json<DeleteAccountRequest>().catch(() => ({}) as DeleteAccountRequest);

    if (typeof body.authProof === "string" && body.authProof) {
      const user = await c.env.DB.prepare("SELECT id, auth_hash FROM users WHERE id = ?").bind(userId).first<Pick<UserRow, "id" | "auth_hash">>();
      if (!user || !(await provesPassphrase(c.env, user, body.authProof))) {
        throw new HTTPException(403, { message: "that is not this account's passphrase" });
      }
    } else if (typeof body.emailCode === "string" && body.emailCode) {
      // Each guess is counted before it is judged, so five wrong ones end the code.
      const pending = await c.env.DB.prepare(
        `UPDATE deletion_codes SET attempts = attempts + 1
          WHERE user_id = ?1 AND expires_at > ?2 AND attempts < ?3 RETURNING code_hash`,
      )
        .bind(userId, Date.now(), CODE_ATTEMPTS)
        .first<{ code_hash: string }>();
      if (!pending || !timingSafeEqual(pending.code_hash, await sha256(body.emailCode.trim()))) {
        throw new HTTPException(403, { message: "the code is wrong or expired -- ask for a new one" });
      }
    } else {
      throw new HTTPException(400, { message: "the passphrase's proof, or the code from the email, is required" });
    }

    await deleteAccount(c.env, userId);
    return c.json({ ok: true });
  })

  /**
   * Mail a code to the address this account is to have (decisions §47).
   * The address is not set until PUT /email brings the code back with the
   * passphrase's proof, and only then is anyone told that another account
   * has it (§62).
   */
  .post("/email/code", async (c) => {
    if (!c.env.MAILER) throw new HTTPException(503, { message: "this server has no mail set up" });
    const body = await c.req.json<{ email?: unknown }>().catch(() => ({}) as { email?: unknown });
    const email = requireEmail(body.email);
    const userId = c.var.device.userId;

    const code = sixDigits();
    const now = Date.now();
    const codeHash = await sha256(code);
    const send = await storeCode(c.env, {
      table: "email_changes",
      email,
      codeHash,
      now,
      store: (allowed) =>
        c.env.DB.prepare(
          `INSERT INTO email_changes (user_id, email, code_hash, sent_at, expires_at, attempts)
           SELECT ?, ?, ?, ?, ?, 0 WHERE ${allowed.sql}
           ON CONFLICT(user_id) DO UPDATE SET email = excluded.email, code_hash = excluded.code_hash,
                  sent_at = excluded.sent_at, expires_at = excluded.expires_at, attempts = 0
            WHERE email_changes.sent_at < ?`,
        ).bind(userId, email, codeHash, now, now + CODE_TTL_MS, ...allowed.values, now - RESEND_AFTER_MS),
    });
    if (send) {
      await c.env.MAILER.send({
        to: email,
        subject: `Your ClipSync code: ${code}`,
        text: [
          `Your code to make ${email} your ClipSync account's address is ${code}.`,
          "",
          "It works once, for 15 minutes, together with your passphrase.",
          "If you didn't ask for it, ignore this email: nothing changes without both.",
        ].join("\n"),
      });
    }
    return c.json({ ok: true }, 202);
  })

  /**
   * Set this account's address: the code mailed to it, and the passphrase's
   * proof. Both, because the address can confirm a deletion on its own, so
   * a stolen device token must not be able to point it elsewhere.
   */
  .put("/email", passphraseLimit, async (c) => {
    const body = await c.req.json<SetEmailRequest>().catch(() => null);
    if (!body || typeof body.authProof !== "string" || typeof body.code !== "string") {
      throw new HTTPException(400, { message: "the address, the code from the email and the passphrase's proof are required" });
    }
    const email = requireEmail(body.email);
    const userId = c.var.device.userId;
    const user = await c.env.DB.prepare("SELECT id, auth_hash, email FROM users WHERE id = ?")
      .bind(userId)
      .first<{ id: string; auth_hash: string | null; email: string | null }>();
    if (!user || !(await provesPassphrase(c.env, user, body.authProof))) {
      throw new HTTPException(403, { message: "that is not this account's passphrase" });
    }
    // Each guess is counted before it is judged, so five wrong ones end the code.
    const pending = await c.env.DB.prepare(
      `UPDATE email_changes SET attempts = attempts + 1
        WHERE user_id = ?1 AND email = ?2 AND expires_at > ?3 AND attempts < ?4 RETURNING code_hash`,
    )
      .bind(userId, email, Date.now(), CODE_ATTEMPTS)
      .first<{ code_hash: string }>();
    if (!pending || !timingSafeEqual(pending.code_hash, await sha256(body.code.trim()))) {
      throw new HTTPException(403, { message: "the code is wrong or expired -- ask for a new one" });
    }

    const [set] = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE users SET email = ?1 WHERE id = ?2 AND NOT EXISTS (SELECT 1 FROM users WHERE email = ?1 AND id != ?2)").bind(
        email,
        userId,
      ),
      c.env.DB.prepare("DELETE FROM email_changes WHERE user_id = ?").bind(userId),
    ]);
    if (!set?.meta.changes) throw new HTTPException(409, { message: "another account already uses this address" });

    // The old address hears of it, so a change nobody meant does not go unseen.
    if (user.email && user.email !== email && c.env.MAILER) {
      await c.env.MAILER.send({
        to: user.email,
        subject: "Your ClipSync account's address changed",
        text: [
          `Your ClipSync account's address is now ${email}, changed from the device "${c.var.device.deviceName}".`,
          "",
          "If that wasn't you, someone has your passphrase: from a device you trust, change it",
          "(clipsync passphrase), then revoke the devices you don't recognise.",
        ].join("\n"),
      });
    }
    return c.json({ ok: true, email });
  })

  /** The account as the server holds it: ciphertext and metadata, no keys in the clear. */
  .get("/export", async (c) => {
    const userId = c.var.device.userId;
    const [user, devices, clips, blobs] = await c.env.DB.batch([
      c.env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId),
      c.env.DB.prepare("SELECT * FROM devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at").bind(userId),
      c.env.DB.prepare("SELECT * FROM clips WHERE user_id = ? ORDER BY created_at, id").bind(userId),
      c.env.DB.prepare("SELECT id, chunks, size FROM blobs WHERE user_id = ? AND attached_at IS NOT NULL").bind(userId),
    ]);
    const row = (user?.results[0] ?? null) as (UserRow & { email: string | null; plan: string }) | null;
    if (!row) throw new HTTPException(404, { message: "account not found" });
    const account = await openUser(c.env, row);
    return c.json<AccountExport>({
      version: 1,
      exportedAt: Date.now(),
      account: {
        id: account.id,
        email: account.email,
        plan: account.plan,
        createdAt: account.created_at,
        kdfSalt: account.kdf_salt,
        kdf: account.kdf,
        wrappedVaultKey: account.wrapped_vault_key,
        keyEpoch: account.key_epoch,
      },
      devices: ((devices?.results ?? []) as DeviceRow[]).map(toDevice),
      clips: ((clips?.results ?? []) as ClipRow[]).map(toClip),
      blobs: (blobs?.results ?? []) as { id: string; chunks: number; size: number }[],
    });
  });

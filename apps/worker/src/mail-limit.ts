/**
 * How many codes one address is mailed in a day (decisions §63).
 *
 * Anyone can have a code mailed to anyone, by signing up or by changing their
 * own account's address, so the count is the recipient's: it is the same one
 * whichever route is used and whoever asks.
 */

import { HTTPException } from "hono/http-exception";

const CODES_A_DAY = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/** An address as counted: no part after a "+", which reaches the same inbox. Keyed, so the table names nobody. */
async function recipientOf(secret: string, email: string): Promise<string> {
  const at = email.lastIndexOf("@");
  const inbox = email.slice(0, at).replace(/(?<=.)\+.*$/, "") + email.slice(at);
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(`clipsync:mail-count:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(inbox)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface PendingCode {
  table: "email_codes" | "email_changes";
  email: string;
  codeHash: string;
  now: number;
  /** Writes the code's row, unless one was sent within the minute, or `allowed` (a condition and its values) is false. */
  store: (allowed: { sql: string; values: unknown[] }) => D1PreparedStatement;
}

/**
 * Store a code that is about to be mailed, and count it. False if one went out
 * within the minute: nothing is to be sent. Throws once the day's are spent,
 * leaving the last code as it was.
 */
export async function storeCode(env: Env, { table, email, codeHash, now, store }: PendingCode): Promise<boolean> {
  const recipient = await recipientOf(env.ADMIN_SECRET, email);
  const dayAgo = now - DAY_MS;
  const spent = "SELECT 1 FROM mail_counts WHERE recipient = ? AND day_start > ? AND sent >= ?";
  const values = [recipient, dayAgo, CODES_A_DAY];
  const [stored] = await env.DB.batch([
    store({ sql: `NOT EXISTS (${spent})`, values }),
    env.DB.prepare(
      `INSERT INTO mail_counts (recipient, day_start, sent)
       SELECT ?1, ?2, 1 WHERE EXISTS (SELECT 1 FROM ${table} WHERE code_hash = ?3 AND sent_at = ?2)
       ON CONFLICT(recipient) DO UPDATE SET
              sent = CASE WHEN day_start > ?4 THEN sent + 1 ELSE 1 END,
              day_start = CASE WHEN day_start > ?4 THEN day_start ELSE ?2 END`,
    ).bind(recipient, now, codeHash, dayAgo),
  ]);
  if (stored?.meta.changes) return true;
  if (await env.DB.prepare(spent).bind(...values).first()) {
    throw new HTTPException(429, { message: "no more codes for this address today -- use the last one sent, or try again tomorrow" });
  }
  return false;
}

/** Counts are no use after the day they are for. */
export function purgeMailCounts(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare("DELETE FROM mail_counts WHERE day_start < ?").bind(now - DAY_MS);
}

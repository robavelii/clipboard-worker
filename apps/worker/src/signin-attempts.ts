/**
 * Limits on guessing a passphrase at sign-in (decisions §62).
 *
 * Kept by email address, not by account, so an address without one is
 * limited the same and the answer says nothing. Two limits: a low one for an
 * address guessed from one place, and a high one over all places, so that one
 * guesser doesn't keep the owner out.
 */

import { sha256 } from "./ids";

export const SIGNIN_WINDOW_MS = 60 * 60 * 1000;
const PER_SOURCE = 10;
const IN_ALL = 100;
const EVERYWHERE = "";

/**
 * Count one attempt, before it is judged, and say whether it may be. One the
 * first limit stops is not counted towards the second.
 */
export async function maySignIn(db: D1Database, email: string, source: string, now: number): Promise<boolean> {
  const emailHash = await sha256(email);
  const count = async (sourceHash: string) =>
    (await db
      .prepare(
        `INSERT INTO signin_attempts (email_hash, source_hash, attempts, window_start) VALUES (?1, ?2, 1, ?3)
         ON CONFLICT(email_hash, source_hash) DO UPDATE SET
           attempts = CASE WHEN window_start > ?4 THEN attempts + 1 ELSE 1 END,
           window_start = CASE WHEN window_start > ?4 THEN window_start ELSE ?3 END
         RETURNING attempts`,
      )
      .bind(emailHash, sourceHash, now, now - SIGNIN_WINDOW_MS)
      .first<{ attempts: number }>())!.attempts;
  return (await count(await sha256(source))) <= PER_SOURCE && (await count(EVERYWHERE)) <= IN_ALL;
}

/** Start over: the passphrase was right, or has been replaced. */
export async function forgetSignIns(db: D1Database, email: string): Promise<void> {
  await db.prepare("DELETE FROM signin_attempts WHERE email_hash = ?").bind(await sha256(email)).run();
}

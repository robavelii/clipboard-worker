/** Deleting what has expired, and telling anyone who would otherwise not know. */

import type { SyncEvent } from "@clipsync/protocol";
import { protectStored } from "./at-rest";
import { deleteBlobs } from "./r2";
import { purgeMailCounts } from "./mail-limit";
import { SIGNIN_WINDOW_MS } from "./signin-attempts";

/** An upload no clip adopted within this long was abandoned. */
const ORPHAN_BLOB_MS = 60 * 60 * 1000;

/**
 * The origin the expiry cron's events carry. No device has this id, so every
 * device applies them.
 */
export const EXPIRY_ORIGIN = "server:expiry";

/** Drop expired link requests. An approval nobody collected made no device. */
export function expireLinkRequests(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare("DELETE FROM link_requests WHERE expires_at < ?").bind(now);
}

/**
 * Codes and tickets that are good for minutes, or days for a signup invite.
 * Two of them hold an email address, which has no reason to outlive its code.
 */
const CODE_TABLES = ["email_codes", "email_changes", "signup_invites", "pair_codes", "sync_tickets"];

export interface PurgeResult {
  clips: number;
  blobs: number;
  linkRequests: number;
  invites: number;
  /** Accounts stored before AT_REST_KEY was set, protected now (decisions §64). */
  protectedAccounts: number;
}

/**
 * The hourly purge. Unpinned clips die on schedule -- clipboard history is a
 * liability as much as a feature -- and each deletion is announced, so an open
 * list drops the row instead of showing it until the next reload.
 */
export async function purgeExpired(env: Env, now: number): Promise<PurgeResult> {
  const [clips, links, invites] = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM clips
        WHERE pinned = 0 AND expires_at IS NOT NULL AND expires_at < ?
        RETURNING id, user_id`,
    ).bind(now),
    expireLinkRequests(env.DB, now),
    env.DB.prepare("DELETE FROM invites WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM signin_attempts WHERE window_start < ?").bind(now - SIGNIN_WINDOW_MS),
    purgeMailCounts(env.DB, now),
    // Kept for the day they are counted over; they hold no address.
    env.DB.prepare("DELETE FROM deletion_codes WHERE expires_at < ?1 AND day_start < ?1 - 86400000").bind(now),
    ...CODE_TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE expires_at < ?`).bind(now)),
  ]);

  const deleted = (clips?.results ?? []) as { id: string; user_id: string }[];

  // Files no clip holds: those of the clips just deleted, any an earlier run
  // or request left behind when it stopped between a clip and its file, and
  // uploads nothing adopted. A clip and its file's attached_at are written in
  // one batch, so a file being adopted is never seen without its clip. R2
  // deletes are free.
  const { results: unheld } = await env.DB.prepare(
    `SELECT id FROM blobs
      WHERE (attached_at IS NULL AND created_at < ?)
         OR (attached_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM clips WHERE clips.blob_id = blobs.id))`,
  )
    .bind(now - ORPHAN_BLOB_MS)
    .all<{ id: string }>();
  const blobIds = unheld.map((row) => row.id);
  await deleteBlobs(env, blobIds);
  const byUser = new Map<string, string[]>();
  for (const row of deleted) {
    byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row.id]);
  }
  for (const [userId, ids] of byUser) {
    const events: SyncEvent[] = ids.map((clipId) => ({
      version: 1,
      eventId: crypto.randomUUID(),
      origin: EXPIRY_ORIGIN,
      timestamp: now,
      type: "clip.deleted",
      clipId,
    }));
    try {
      await env.SYNC.getByName(userId).broadcastAll(events);
    } catch (error) {
      // The rows are gone either way; a missed event costs a stale row until
      // the next reload, not correctness.
      console.error({ msg: "expiry fanout failed", userId, error });
    }
  }

  return {
    clips: deleted.length,
    blobs: blobIds.length,
    linkRequests: links?.meta.changes ?? 0,
    invites: invites?.meta.changes ?? 0,
    protectedAccounts: await protectStored(env).catch((error: unknown) => {
      console.error({ msg: "protecting stored keys failed", error: String(error) });
      return 0;
    }),
  };
}

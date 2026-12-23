/**
 * How much history a plan keeps (decisions §63): a number of unpinned clips,
 * and the bytes of their envelopes. Past either, the account's oldest go, as
 * its oldest files do when storage is full.
 *
 * Counting reads every clip the account has, so it is done once in a while
 * and not on every copy. An account can be over by what it wrote since.
 */

import type { Plan } from "./plans";
import { evictClips } from "./r2";

/** Copies between two counts. */
export const TRIM_EVERY = 50;

const hasLimit = (plan: Plan) => plan.maxClips !== null || plan.clipBytes !== null;

/**
 * Note one copy, in the batch that stores it: a statement whose row says
 * whether this is the one to count at. None for a plan that keeps everything.
 */
export function noteCopy(db: D1Database, plan: Plan, userId: string): D1PreparedStatement[] {
  if (!hasLimit(plan)) return [];
  return [
    db
      .prepare(
        `UPDATE users SET clips_since_trim = CASE WHEN clips_since_trim + 1 >= ?1 THEN 0 ELSE clips_since_trim + 1 END
          WHERE id = ?2 RETURNING clips_since_trim = 0 AS due`,
      )
      .bind(TRIM_EVERY, userId),
  ];
}

/** Whether noteCopy's row says the time has come. */
export const trimDue = (noted: D1Result | undefined): boolean =>
  Boolean((noted?.results[0] as { due?: number } | undefined)?.due);

/** Delete the unpinned clips past the plan's limits, oldest first. */
export async function trimHistory(env: Env, userId: string, plan: Plan, now: number): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT id FROM (
       SELECT id, ROW_NUMBER() OVER newest AS place, SUM(LENGTH(envelope)) OVER newest AS bytes
         FROM clips WHERE user_id = ?1 AND pinned = 0
       WINDOW newest AS (ORDER BY created_at DESC, id DESC ROWS UNBOUNDED PRECEDING))
      WHERE place > ?2 OR bytes > ?3`,
  )
    .bind(userId, plan.maxClips, plan.clipBytes)
    .all<{ id: string }>();
  if (!results.length) return;
  await evictClips(env, userId, results.map((row) => row.id), now);
  console.log({ msg: "trimmed history to the plan's limits", clips: results.length });
}

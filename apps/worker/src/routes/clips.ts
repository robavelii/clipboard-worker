/**
 * Clipboard history.
 *
 * `envelope` is ciphertext the server cannot read and `contentHash` is an HMAC
 * under a key the server never holds, so dedupe works without the server ever
 * learning anything about the content.
 */

import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  MAX_ENVELOPE_BYTES,
  MAX_REENCRYPT_BATCH,
  STALE_EPOCH_ERROR,
  type ApiError,
  type Clip,
  type ClipType,
  type CreateClipRequest,
  type CreateClipResponse,
  type ListClipsResponse,
  type ReencryptClipsRequest,
  type ReencryptClipsResponse,
  type SyncEvent,
} from "@clipsync/protocol";
import { peekClipHeader } from "@clipsync/crypto";
import { noteCopy, trimDue, trimHistory } from "../history";
import { accountLimit } from "../limits";
import { deleteBlobs } from "../r2";
import type { BlobRow } from "./blobs";
import { requireDevice, type AuthVars } from "../auth";
import { toClip, type ClipRow } from "../db";
import { newId } from "../ids";
import type { Plan } from "../plans";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/** An HMAC in base64url is 43 characters; the server only needs an end to it. */
const MAX_HASH_LENGTH = 128;

/**
 * How much longer an envelope that replaces a pinned clip's may be. The text
 * is the same, so only its header differs. Unpinned clips are held to the
 * plan's bytes instead (history.ts).
 */
const PINNED_GROWTH = 1024;

type AppEnv = { Bindings: Env; Variables: AuthVars };

/**
 * `?before=`: `<createdAt>.<id>` as nextCursor hands it out. A bare
 * timestamp, from clients that predate the id half, still pages -- with the
 * old gap at a shared millisecond: its empty id sorts before every real one,
 * so it keeps meaning "older than this timestamp".
 */
function parseCursor(raw: string | undefined): { createdAt: number; id: string } | null {
  if (!raw) return null;
  const dot = raw.indexOf(".");
  const createdAt = Number(dot === -1 ? raw : raw.slice(0, dot));
  if (!Number.isSafeInteger(createdAt) || createdAt <= 0) return null;
  return { createdAt, id: dot === -1 ? "" : raw.slice(dot + 1) };
}

/**
 * A clip envelope this device may store: a v2 whose readable header names
 * this device and the clip's type. v1, which says neither, is only read back
 * from rows stored before v2 (decisions §24). The header is authenticated
 * only to clients, but checking it here keeps an honest server's rows and
 * envelopes in agreement -- which is what clients hold them to.
 */
function assertEnvelope(envelope: string, deviceId: string, type: ClipType): void {
  const header = peekClipHeader(envelope);
  if (!header) {
    throw new HTTPException(400, { message: "a clip needs a v2 envelope" });
  }
  if (header.device !== deviceId || header.type !== type) {
    throw new HTTPException(400, {
      message: "a v2 envelope must name the device writing it and the clip's type",
    });
  }
}

const CLIP_TYPES: readonly ClipType[] = ["text", "image", "file"];

/**
 * When a clip written now expires unpinned, under the account's plan. Files
 * go sooner: they are big.
 */
function expiryFor(plan: Plan, type: string, now: number): number {
  return now + (type === "text" ? plan.textTtlDays : plan.fileTtlDays) * 86_400_000;
}

/**
 * The blob an image or file clip adopts: this user's, not yet adopted, and
 * with every chunk uploaded to exactly its declared size.
 */
async function uploadedBlob(c: Context<AppEnv>, blobId: unknown): Promise<BlobRow> {
  if (typeof blobId !== "string") {
    throw new HTTPException(400, { message: "image and file clips need a blobId" });
  }
  const blob = await c.env.DB.prepare(
    `SELECT b.*,
            (SELECT COUNT(*) FROM blob_chunks WHERE blob_id = b.id) AS uploaded,
            (SELECT COALESCE(SUM(size), 0) FROM blob_chunks WHERE blob_id = b.id) AS uploaded_bytes
       FROM blobs b WHERE b.id = ? AND b.user_id = ?`,
  )
    .bind(blobId, c.var.device.userId)
    .first<BlobRow & { uploaded: number; uploaded_bytes: number }>();
  if (!blob) throw new HTTPException(404, { message: "blob not found" });
  if (blob.attached_at !== null) {
    throw new HTTPException(409, { message: "blob is already part of a clip" });
  }
  if (blob.uploaded !== blob.chunks || blob.uploaded_bytes !== blob.size) {
    throw new HTTPException(409, {
      message: `blob is incomplete: ${blob.uploaded} of ${blob.chunks} chunks uploaded`,
    });
  }
  return blob;
}

/** A write under a vault key the account has rotated away from. */
function staleEpoch(c: Context<AppEnv, string>, epoch: number) {
  return c.json<ApiError>(
    {
      error: STALE_EPOCH_ERROR,
      message: `the vault was re-keyed (now epoch ${epoch}) -- fetch the new key and write again`,
    },
    409,
  );
}

/**
 * Persist first, then fan out. A client that never receives the push can still
 * recover the clip from history; the reverse is not true.
 */
async function publish(
  c: Context<AppEnv, string>,
  userId: string,
  event: SyncEvent,
): Promise<void> {
  c.executionCtx.waitUntil(
    (async () => {
      try {
        await c.env.SYNC.getByName(userId).broadcast(event);
      } catch (error) {
        console.error({ msg: "fanout failed", type: event.type, error });
      }
    })(),
  );
}

function event<T extends SyncEvent["type"]>(
  type: T,
  origin: string,
): { version: 1; eventId: string; origin: string; timestamp: number; type: T } {
  return {
    version: 1,
    eventId: crypto.randomUUID(),
    origin,
    timestamp: Date.now(),
    type,
  };
}

export const clipRoutes = new Hono<AppEnv>()

  .use("*", requireDevice)

  .post("/", accountLimit("clip"), async (c) => {
    const body = await c.req.json<CreateClipRequest>().catch(() => null);
    if (
      !body ||
      typeof body.envelope !== "string" ||
      typeof body.contentHash !== "string" ||
      !body.envelope ||
      !body.contentHash
    ) {
      throw new HTTPException(400, {
        message: "envelope and contentHash are required",
      });
    }
    if (body.contentHash.length > MAX_HASH_LENGTH) {
      throw new HTTPException(400, { message: `contentHash exceeds ${MAX_HASH_LENGTH} characters` });
    }
    if (body.envelope.length > MAX_ENVELOPE_BYTES) {
      throw new HTTPException(413, {
        message: `envelope exceeds ${MAX_ENVELOPE_BYTES} bytes`,
      });
    }

    const { userId, deviceId } = c.var.device;
    const now = Date.now();
    const type: ClipType = body.type ?? "text";
    if (!CLIP_TYPES.includes(type)) {
      throw new HTTPException(400, { message: `type must be one of ${CLIP_TYPES.join(", ")}` });
    }
    assertEnvelope(body.envelope, deviceId, type);
    if (type === "file" && !c.var.device.plan.files) {
      throw new HTTPException(403, { message: "this account's plan syncs text and images, not other files" });
    }
    if (type === "text" && body.blobId !== undefined) {
      throw new HTTPException(400, { message: "text clips carry no blob" });
    }
    const blob = type === "text" ? null : await uploadedBlob(c, body.blobId);

    // Clips are only stored under the current vault key. A device that has
    // not picked up a re-key yet is sent to fetch it, rather than leaving new
    // ciphertext under a key a revoked device may still hold. Older clients
    // send no epoch: they are on 0, and stop being accepted after a re-key.
    const keyEpoch = body.keyEpoch ?? 0;

    const clip: Clip = {
      id: newId("clip"),
      deviceId,
      type,
      envelope: body.envelope,
      contentHash: body.contentHash,
      size: Number.isFinite(body.size) ? Math.max(0, body.size | 0) : 0,
      pinned: false,
      createdAt: now,
      expiresAt: expiryFor(c.var.device.plan, type, now),
      keyEpoch,
      blobId: blob?.id ?? null,
    };

    // Everything the write depends on, and the write itself, in one round
    // trip (decisions §31). The database lives in one region, so from most
    // places every separate query is a crossing there and back, and a copy
    // waits on all of them before any other device hears of it.
    //
    // A batch runs as one transaction, in order. The insert -- a new copy,
    // the common case -- is guarded on the epoch and on no clip already
    // holding this content, so it lands only when the reads before it say it
    // should. The blob is adopted only if the clip was written: a stale epoch
    // leaves it free for the retry.
    const { plan } = c.var.device;
    const noted = noteCopy(c.env.DB, plan, userId);
    const done = await c.env.DB.batch([
      ...noted,
      c.env.DB.prepare("SELECT key_epoch FROM users WHERE id = ?").bind(userId),
      // Dedupe across the whole history, not just the newest clip.
      //
      // Copying something you copied last week should move that entry back
      // to the top, not add a second identical row -- which is what every
      // clipboard manager does, and what stops a deleted secret quietly
      // reappearing every time it is copied again.
      c.env.DB.prepare(
        `SELECT * FROM clips WHERE user_id = ? AND content_hash = ?
          ORDER BY created_at DESC LIMIT 1`,
      ).bind(userId, body.contentHash),
      c.env.DB.prepare(
        `SELECT id FROM clips WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`,
      ).bind(userId),
      c.env.DB.prepare(
        `INSERT INTO clips
           (id, user_id, device_id, type, envelope, content_hash, size, pinned,
            created_at, expires_at, key_epoch, blob_id)
         SELECT ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?
          WHERE (SELECT key_epoch FROM users WHERE id = ?) = ?
            AND NOT EXISTS (SELECT 1 FROM clips WHERE user_id = ? AND content_hash = ?)`,
      ).bind(
        clip.id,
        userId,
        clip.deviceId,
        clip.type,
        clip.envelope,
        clip.contentHash,
        clip.size,
        clip.createdAt,
        clip.expiresAt,
        keyEpoch,
        clip.blobId,
        userId,
        keyEpoch,
        userId,
        clip.contentHash,
      ),
      ...(blob
        ? [
            c.env.DB.prepare(
              `UPDATE blobs SET attached_at = ?
                WHERE id = ? AND EXISTS (SELECT 1 FROM clips WHERE id = ?)`,
            ).bind(now, blob.id, clip.id),
          ]
        : []),
    ]);
    const [epochRead, existingRead, newestRead, inserted] = done.slice(noted.length);
    if (noted.length && trimDue(done[0])) {
      c.executionCtx.waitUntil(
        trimHistory(c.env, userId, plan, now).catch((error: unknown) => console.error({ msg: "trimming history failed", error: String(error) })),
      );
    }

    const current = epochRead!.results[0] as { key_epoch: number } | undefined;
    if (current?.key_epoch !== keyEpoch) {
      return staleEpoch(c, current?.key_epoch ?? 0);
    }

    if (inserted!.meta.changes) {
      await publish(c, userId, { ...event("clip.created", deviceId), clip });
      return c.json<CreateClipResponse>({
        id: clip.id,
        createdAt: clip.createdAt,
        deduped: false,
      });
    }

    // Not inserted, with the epoch current: this content is already in
    // history, and the copy moves it back to the top.
    const existing = existingRead!.results[0] as ClipRow | undefined;
    const newest = newestRead!.results[0] as { id: string } | undefined;
    if (!existing) throw new Error("clip neither inserted nor already stored");

    // Already on top: nothing to reorder, and no reason to tell anyone.
    // Clipboard managers re-announce the current selection constantly.
    // The copy just uploaded is surplus: the stored one stays with its
    // envelope, which holds the stored blob's key.
    if (newest?.id === existing.id) {
      if (blob) await deleteBlobs(c.env, [blob.id]);
      return c.json<CreateClipResponse>({
        id: existing.id,
        createdAt: existing.created_at,
        deduped: true,
      });
    }

    if (existing.pinned && body.envelope.length > existing.envelope.length + PINNED_GROWTH) {
      throw new HTTPException(413, { message: "this envelope is bigger than the pinned clip it repeats" });
    }

    const bumpedAt = now;
    const expiresAt = existing.pinned
      ? existing.expires_at
      : expiryFor(c.var.device.plan, existing.type, bumpedAt);

    // The new envelope replaces the stored one. Same plaintext, but a v2
    // envelope vouches for who copied it and when, and a device checks
    // that against the row: the old one names the first copy.
    // For an image or file the new envelope holds the new blob's key, so
    // the row moves to the new blob and the old one goes.
    await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE clips SET created_at = ?, device_id = ?, expires_at = ?, envelope = ?,
                blob_id = COALESCE(?, blob_id)
          WHERE id = ? AND user_id = ?`,
      ).bind(bumpedAt, deviceId, expiresAt, body.envelope, blob?.id ?? null, existing.id, userId),
      ...(blob
        ? [c.env.DB.prepare("UPDATE blobs SET attached_at = ? WHERE id = ?").bind(now, blob.id)]
        : []),
    ]);
    if (blob && existing.blob_id) await deleteBlobs(c.env, [existing.blob_id]);

    const bumped = toClip({
      ...existing,
      created_at: bumpedAt,
      device_id: deviceId,
      expires_at: expiresAt,
      envelope: body.envelope,
      blob_id: blob?.id ?? existing.blob_id,
    });

    await publish(c, userId, {
      ...event("clip.bumped", deviceId),
      clip: bumped,
    });

    return c.json<CreateClipResponse>({
      id: existing.id,
      createdAt: bumpedAt,
      deduped: true,
    });
  })

  /**
   * Newest-first history page. There is no `q=` parameter: the rows are
   * ciphertext, so search happens on the client after decryption.
   *
   * `?pinned=1` returns every pinned clip instead, unpaged. Clients list pins
   * first, and a pin older than the pages they have loaded would otherwise be
   * missing from the top of the list. Pins never expire, but they are chosen
   * one at a time, so the set stays small; MAX_LIMIT bounds it regardless.
   */
  .get("/", async (c) => {
    if (c.req.query("pinned") === "1") {
      const { results } = await c.env.DB.prepare(
        `SELECT * FROM clips WHERE user_id = ? AND pinned = 1
          ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
        .bind(c.var.device.userId, MAX_LIMIT)
        .all<ClipRow>();
      return c.json<ListClipsResponse>({
        clips: results.map(toClip),
        nextCursor: null,
      });
    }

    const limit = Math.min(
      Math.max(Number(c.req.query("limit")) || DEFAULT_LIMIT, 1),
      MAX_LIMIT,
    );
    const before = parseCursor(c.req.query("before"));
    // `?epochBelow=N`: only clips still under a key older than epoch N, for
    // re-encrypting history after a re-key.
    const epochBelow = c.req.query("epochBelow");

    const where = ["user_id = ?"];
    const params: unknown[] = [c.var.device.userId];
    if (before) {
      // Strictly after the cursor in (created_at, id) order. created_at
      // alone skips a clip sharing the last one's millisecond, which a
      // re-encryption pass or a bump makes likely.
      where.push("(created_at < ? OR (created_at = ? AND id < ?))");
      params.push(before.createdAt, before.createdAt, before.id);
    }
    if (epochBelow !== undefined) {
      where.push("key_epoch < ?");
      params.push(Number(epochBelow) || 0);
    }

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM clips WHERE ${where.join(" AND ")}
        ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
      .bind(...params, limit + 1)
      .all<ClipRow>();
    const page = results.slice(0, limit);
    const last = page.at(-1);

    return c.json<ListClipsResponse>({
      clips: page.map(toClip),
      nextCursor: results.length > limit && last ? `${last.created_at}.${last.id}` : null,
    });
  })

  /**
   * Move clips to the current vault key after a re-key.
   *
   * The client decrypts each with the key it was stored under and sends it
   * back encrypted under the current one, with a fresh dedupe tag. Each write
   * is conditional on the clip still being at `fromEpoch` and the account
   * still being at the epoch this request targets, so a replay, a race with
   * another device doing the same, or a second re-key all write nothing.
   */
  .post("/reencrypt", async (c) => {
    const body = await c.req
      .json<Partial<ReencryptClipsRequest>>()
      .catch(() => ({}) as Partial<ReencryptClipsRequest>);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length || items.length > MAX_REENCRYPT_BATCH) {
      throw new HTTPException(400, {
        message: `items must hold 1 to ${MAX_REENCRYPT_BATCH} clips`,
      });
    }
    for (const item of items) {
      if (
        !item ||
        typeof item.id !== "string" ||
        !Number.isInteger(item.fromEpoch) ||
        typeof item.envelope !== "string" ||
        !CLIP_TYPES.includes(peekClipHeader(item.envelope)?.type as ClipType) ||
        item.envelope.length > MAX_ENVELOPE_BYTES ||
        typeof item.contentHash !== "string" ||
        !item.contentHash ||
        item.contentHash.length > MAX_HASH_LENGTH
      ) {
        throw new HTTPException(400, {
          message: "each item needs id, fromEpoch, a v2 envelope and contentHash",
        });
      }
    }

    const userId = c.var.device.userId;
    const current = await c.env.DB.prepare(
      "SELECT key_epoch FROM users WHERE id = ?",
    )
      .bind(userId)
      .first<{ key_epoch: number }>();
    const epoch = current?.key_epoch ?? 0;

    const results = await c.env.DB.batch(
      items.map((item) =>
        c.env.DB.prepare(
          // The envelope must name the device the row does: re-encryption
          // moves a clip to a new key, it does not re-attribute it.
          `UPDATE clips SET envelope = ?, content_hash = ?, key_epoch = ?
            WHERE id = ? AND user_id = ? AND key_epoch = ? AND key_epoch < ?
              AND device_id = ? AND type = ?
              AND (pinned = 0 OR LENGTH(envelope) + ? >= ?)
              AND (SELECT key_epoch FROM users WHERE id = ?) = ?`,
        ).bind(
          item.envelope,
          item.contentHash,
          epoch,
          item.id,
          userId,
          item.fromEpoch,
          epoch,
          peekClipHeader(item.envelope)!.device,
          peekClipHeader(item.envelope)!.type,
          PINNED_GROWTH,
          item.envelope.length,
          userId,
          epoch,
        ),
      ),
    );

    return c.json<ReencryptClipsResponse>({
      updated: results.reduce((n, r) => n + (r.meta.changes ?? 0), 0),
      epoch,
    });
  })

  .get("/:id", async (c) => {
    const row = await c.env.DB.prepare(
      "SELECT * FROM clips WHERE id = ? AND user_id = ?",
    )
      .bind(c.req.param("id"), c.var.device.userId)
      .first<ClipRow>();

    if (!row) throw new HTTPException(404, { message: "clip not found" });
    return c.json<Clip>(toClip(row));
  })

  .delete("/:id", async (c) => {
    const id = c.req.param("id");
    const gone = await c.env.DB.prepare(
      "DELETE FROM clips WHERE id = ? AND user_id = ? RETURNING blob_id",
    )
      .bind(id, c.var.device.userId)
      .first<{ blob_id: string | null }>();

    if (!gone) {
      throw new HTTPException(404, { message: "clip not found" });
    }
    if (gone.blob_id) await deleteBlobs(c.env, [gone.blob_id]);

    await publish(c, c.var.device.userId, {
      ...event("clip.deleted", c.var.device.deviceId),
      clipId: id,
    });
    return c.json({ ok: true });
  })

  /**
   * Pinned clips survive the expiry cron. A plan with `maxPins` caps how many
   * may be pinned at once, counted in the same statement, so two pins at once
   * cannot both take the last place. Pins are also held to the plan's clips
   * and bytes, or pinning would be a way around those. Unpinning, or pinning a clip that is
   * already pinned, is never refused.
   */
  .post("/:id/pin", async (c) => {
    const id = c.req.param("id");
    const body = await c.req
      .json<{ pinned?: boolean }>()
      .catch(() => ({}) as { pinned?: boolean });
    const pinned = body.pinned !== false;
    const { plan, userId } = c.var.device;
    const caps = [plan.maxPins, plan.maxClips].filter((n) => n !== null);
    const maxPins = caps.length ? Math.min(...caps) : null;

    const res = await c.env.DB.prepare(
      `UPDATE clips SET pinned = ?1,
              expires_at = CASE WHEN ?1 THEN NULL WHEN type = 'text' THEN ?2 ELSE ?3 END
        WHERE id = ?4 AND user_id = ?5
          AND (?1 = 0 OR pinned = 1
               OR ((?6 IS NULL OR (SELECT COUNT(*) FROM clips WHERE user_id = ?5 AND pinned = 1) < ?6)
                   AND (?7 IS NULL OR LENGTH(envelope) + (SELECT COALESCE(SUM(LENGTH(p.envelope)), 0) FROM clips p
                                                           WHERE p.user_id = ?5 AND p.pinned = 1) <= ?7)))`,
    )
      .bind(
        pinned ? 1 : 0,
        expiryFor(plan, "text", Date.now()),
        expiryFor(plan, "file", Date.now()),
        id,
        userId,
        maxPins,
        plan.clipBytes,
      )
      .run();

    if (!res.meta.changes) {
      const found = await c.env.DB.prepare(
        `SELECT (SELECT COUNT(*) FROM clips WHERE user_id = ?2 AND pinned = 1) AS pins
           FROM clips WHERE id = ?1 AND user_id = ?2`,
      )
        .bind(id, userId)
        .first<{ pins: number }>();
      if (!found) throw new HTTPException(404, { message: "clip not found" });
      throw new HTTPException(403, {
        message:
          maxPins !== null && found.pins >= maxPins
            ? `this account's plan keeps ${maxPins} pinned clips -- unpin one first`
            : "this account's pinned clips are as big as its plan allows -- unpin one first",
      });
    }

    await publish(c, c.var.device.userId, {
      ...event("clip.pinned", c.var.device.deviceId),
      clipId: id,
      pinned,
    });
    return c.json({ ok: true, pinned });
  });

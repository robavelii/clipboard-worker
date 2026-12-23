/**
 * What the database may hold of a passphrase (decisions §64).
 *
 * Two columns of `users` can check a guess at one: the wrapped vault key and
 * the proof's hash. With AT_REST_KEY set, a secret of the server that is
 * never in the database, the first is stored encrypted ("s1.") and the second
 * as an HMAC ("p1."), each bound to its account. Both name the key they were
 * made with, so a server started with another one says that, and not that the
 * passphrase is wrong.
 *
 * Without the key both are stored as they come. Rows stored that way keep
 * working once it is set, and the hourly purge protects them.
 */

import { HTTPException } from "hono/http-exception";
import type { UserRow } from "./db";
import { sha256, timingSafeEqual } from "./ids";

const MIN_SECRET_LENGTH = 32;
/** How many accounts one purge protects: one read and one write, well under D1's limits. */
const PER_RUN = 500;

const encoder = new TextEncoder();

interface AtRestKeys {
  /** Names the secret in what is stored; says nothing about it. */
  id: string;
  wrap: CryptoKey;
  proof: CryptoKey;
}

const unavailable = (message: string) => new HTTPException(503, { message });
const wrongKey = () =>
  unavailable("this server cannot open its stored keys: AT_REST_KEY is missing, or not the one they were stored with -- its operator has to put it back");

const b64 = (bytes: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function keysOf(env: Env): Promise<AtRestKeys | null> {
  const secret = env.AT_REST_KEY;
  if (!secret) return null;
  if (secret.length < MIN_SECRET_LENGTH) {
    throw unavailable(`AT_REST_KEY must be at least ${MIN_SECRET_LENGTH} random characters`);
  }
  const base = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveBits", "deriveKey"]);
  const from = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode(info) });
  const [id, wrap, proof] = await Promise.all([
    crypto.subtle.deriveBits(from("clipsync:at-rest-id:v1"), base, 48),
    crypto.subtle.deriveKey(from("clipsync:at-rest-wrap:v1"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
    crypto.subtle.deriveKey(from("clipsync:at-rest-proof:v1"), base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]),
  ]);
  return { id: b64(id), wrap, proof };
}

const wrapParams = (iv: Uint8Array, userId: string) => ({ name: "AES-GCM", iv, additionalData: encoder.encode(userId) });

async function protectKey(keys: AtRestKeys, userId: string, wrapped: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(wrapParams(iv, userId), keys.wrap, encoder.encode(wrapped));
  return `s1.${keys.id}.${b64(iv)}.${b64(sealed)}`;
}

async function protectHash(keys: AtRestKeys, userId: string, authHash: string): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", keys.proof, encoder.encode(`${userId}\n${authHash}`));
  return `p1.${keys.id}.${b64(mac)}`;
}

/** A client's wrapped key and proof hash, as they go into `users`. */
export async function forStorage(env: Env, userId: string, wrapped: string, authHash: string): Promise<{ wrapped: string; authHash: string }> {
  const keys = await keysOf(env);
  if (!keys) return { wrapped, authHash };
  return { wrapped: await protectKey(keys, userId, wrapped), authHash: await protectHash(keys, userId, authHash) };
}

/**
 * The forms a proof hash may be stored in, for `auth_hash IN (?, ?)`: the
 * one it is stored in now, first, and as it came, on a row from before.
 */
export async function storedHashes(env: Env, userId: string, authHash: string): Promise<[string, string]> {
  const keys = await keysOf(env);
  return [keys ? await protectHash(keys, userId, authHash) : authHash, authHash];
}

/** Whether `proof` is the one `user` was stored with. */
export async function provesPassphrase(env: Env, user: Pick<UserRow, "id" | "auth_hash">, proof: string): Promise<boolean> {
  const { id, auth_hash: stored } = user;
  if (!stored) return false;
  if (stored.startsWith("p1.") && stored.split(".")[1] !== (await keysOf(env))?.id) throw wrongKey();
  const [now, before] = await storedHashes(env, id, await sha256(proof));
  return timingSafeEqual(stored, now) || timingSafeEqual(stored, before);
}

/** A `users` row as read, with its wrapped key as the client made it. */
export async function openUser<T extends Pick<UserRow, "id" | "wrapped_vault_key">>(env: Env, row: T): Promise<T> {
  const stored = row.wrapped_vault_key;
  if (!stored?.startsWith("s1.")) return row;
  const [, id, iv, sealed] = stored.split(".");
  const keys = await keysOf(env);
  if (!keys || id !== keys.id || !iv || !sealed) throw wrongKey();
  try {
    const wrapped = await crypto.subtle.decrypt(wrapParams(unb64(iv), row.id), keys.wrap, unb64(sealed));
    return { ...row, wrapped_vault_key: new TextDecoder().decode(wrapped) };
  } catch {
    throw unavailable("this account's stored key is damaged");
  }
}

/** Protects accounts stored without the key. Returns how many it did; the next run takes the rest. */
export async function protectStored(env: Env): Promise<number> {
  const keys = await keysOf(env);
  if (!keys) return 0;
  const { results } = await env.DB.prepare(
    `SELECT id, wrapped_vault_key, auth_hash FROM users
      WHERE wrapped_vault_key NOT LIKE 's1.%' OR auth_hash NOT LIKE 'p1.%' LIMIT ?`,
  )
    .bind(PER_RUN)
    .all<Pick<UserRow, "id" | "wrapped_vault_key" | "auth_hash">>();
  if (!results.length) return 0;

  const rows = await Promise.all(
    results.map(async ({ id, wrapped_vault_key: wrapped, auth_hash: hash }) => ({
      id,
      wrapped,
      hash,
      newWrapped: wrapped && !wrapped.startsWith("s1.") ? await protectKey(keys, id, wrapped) : wrapped,
      newHash: hash && !hash.startsWith("p1.") ? await protectHash(keys, id, hash) : hash,
    })),
  );
  // Only where nothing changed since the read: a new passphrase must not be undone.
  const done = await env.DB.prepare(
    `UPDATE users SET wrapped_vault_key = json_extract(r.value, '$.newWrapped'), auth_hash = json_extract(r.value, '$.newHash')
       FROM json_each(?) AS r
      WHERE users.id = json_extract(r.value, '$.id')
        AND users.wrapped_vault_key IS json_extract(r.value, '$.wrapped')
        AND users.auth_hash IS json_extract(r.value, '$.hash')`,
  )
    .bind(JSON.stringify(rows))
    .run();
  return done.meta.changes;
}

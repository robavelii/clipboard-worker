/** D1 row shapes and the mappers to the shared wire types. */

import type { Clip, Device, Platform } from "@clipsync/protocol";
import { isKnownKdf } from "@clipsync/crypto";
import { HTTPException } from "hono/http-exception";
import { openUser } from "./at-rest";

export interface UserRow {
  id: string;
  kdf_salt: string;
  /** The KDF its passphrase goes through; null is PBKDF2 (§66). Set with `wrapped_vault_key`. */
  kdf: string | null;
  /** Sealed under the passphrase-derived KEK; null until migrated. Stored protected: read a row through `openUser` (at-rest.ts). */
  wrapped_vault_key: string | null;
  /** SHA-256 of the passphrase proof, as stored: compare with `provesPassphrase` or `storedHashes`. null on accounts that predate it. */
  auth_hash: string | null;
  /** Which vault key is current; each re-key bumps it. */
  key_epoch: number;
  created_at: number;
  /** The account's address, lowercased; null for one bootstrap made, until one is set (§45, §47). */
  email?: string | null;
}

export interface DeviceRow {
  id: string;
  user_id: string;
  name: string;
  platform: string;
  token_hash: string;
  created_at: number;
  last_seen: number | null;
  revoked_at: number | null;
  /** Long-term ECDH public key; null until the device registers one. */
  public_key: string | null;
  /** The voucher for it, which only the account's devices can check (§56). */
  key_voucher: string | null;
}

export interface ClipRow {
  id: string;
  user_id: string;
  device_id: string;
  type: string;
  envelope: string;
  content_hash: string;
  size: number;
  pinned: number;
  created_at: number;
  expires_at: number | null;
  key_epoch: number;
  blob_id: string | null;
}

export function toDevice(row: DeviceRow): Device {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform as Platform,
    createdAt: row.created_at,
    lastSeen: row.last_seen,
    publicKey: row.public_key,
    keyVoucher: row.key_voucher,
  };
}

export function toClip(row: ClipRow): Clip {
  return {
    id: row.id,
    deviceId: row.device_id,
    type: row.type as Clip["type"],
    envelope: row.envelope,
    contentHash: row.content_hash,
    size: row.size,
    pinned: row.pinned === 1,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    keyEpoch: row.key_epoch,
    blobId: row.blob_id ?? null,
  };
}

/**
 * The account `id`. Every request that acts for an account names it -- by
 * the calling device, or the code, invite or link it presents -- and reads
 * it here, never "the" account: a server can hold several.
 */
export async function getUserById(env: Env, id: string): Promise<UserRow | null> {
  const row = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
  return row && openUser(env, row);
}

/**
 * The admin's account: the one `bootstrap` creates, and enrols the admin
 * secret's devices into. Marked, not the oldest, so that once it is deleted
 * the admin secret makes a new one rather than joining someone else's
 * (decisions §46). Only bootstrap asks for it.
 */
export async function adminUser(env: Env): Promise<UserRow | null> {
  const row = await env.DB.prepare("SELECT * FROM users WHERE admin = 1").first<UserRow>();
  return row && openUser(env, row);
}

/** Raw P-256 point, base64url: 65 bytes -> 87 characters. */
export const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{87}$/;

/** A vault key wrapped under a passphrase: "k1.", or "k2.", bound to its account and epoch (§59). */
export const WRAPPED_KEY_PATTERN = /^k[12]\./;

/**
 * The KDF of a new passphrase, as its client names it: null (PBKDF2) when it
 * names none, as clients from before §66 do. One this server doesn't know is
 * refused, since a device that doesn't either could never sign in.
 */
export function assertKdf(value: unknown): string | null {
  const kdf = value ?? null;
  if (!isKnownKdf(kdf)) throw new HTTPException(400, { message: "kdf is not one this server knows" });
  return kdf;
}

/** A voucher for a public key: "m1." and an HMAC-SHA256, base64url (§56). */
export const KEY_VOUCHER_PATTERN = /^m1\.[A-Za-z0-9_-]{43}$/;

/**
 * Client-side envelope encryption for ClipSync.
 *
 * Runs unchanged in the browser, in Node >= 20 and in Workers: WebCrypto only,
 * no platform imports. The Worker imports this module for *nothing but* types --
 * it never holds a key.
 *
 * Key hierarchy:
 *
 *   passphrase --KDF(salt)--> master ----------HKDF("kek")--> KEK
 *                                          |                     |
 *                                          `--HKDF("auth")--> passphrase proof
 *                                                     unwraps    v
 *   vault key (32 random bytes) <------------- wrapped vault key (server-held)
 *        |--HKDF("enc")-----> AES-GCM-256 key
 *        `--HKDF("dedupe")--> HMAC-SHA256 key
 *
 * The KDF is per account: PBKDF2 at 600k iterations, or Argon2id (see
 * {@link ARGON2ID}).
 *
 * The vault key, not the passphrase, is what actually protects clips. The
 * passphrase only unlocks it. That indirection buys two things:
 *
 *   - changing the passphrase re-wraps 32 bytes instead of re-encrypting
 *     every clip ever stored;
 *   - a device linked by QR receives the vault key alone, so it can read the
 *     clipboard without ever learning the passphrase that guards it.
 *
 * Accounts created before the vault key existed derived the content keys
 * straight from `master`. For those, the vault key *is* `master` -- see
 * {@link openVault} -- so migrating re-wraps 32 bytes and leaves every
 * existing clip decryptable, bit for bit.
 *
 * The salt is public (stored server-side, handed out at pair time). The
 * passphrase never leaves the device.
 */

export const PBKDF2_ITERATIONS = 600_000;
/**
 * An account whose passphrase goes through Argon2id says so with this name,
 * and one that says nothing uses PBKDF2. The name stands for the settings as
 * well (argon2id.ts), so changing them means a new name (decisions §66).
 */
export const ARGON2ID = "argon2id-v1";
export const ENVELOPE_PREFIX = "v1";
export const WRAPPED_KEY_PREFIX = "k1";
/** Bound to its account and epoch (decisions §59). */
export const BOUND_KEY_PREFIX = "k2";

const IV_BYTES = 12;
const SALT_BYTES = 16;

import { fromBase64Url, toBase64Url } from "./base64";
import { chainKey } from "./device";
import type { HeldVaultKey, LockedVaultKey } from "./locked";
import { verifyKeyVoucher, voucherKey, vouchForKey } from "./voucher";

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface VaultKeys {
  /** AES-GCM-256, encrypts clipboard payloads. */
  readonly enc: CryptoKey;
  /** HMAC-SHA256, produces server-visible dedupe tags. */
  readonly dedupe: CryptoKey;
}

export { fromBase64Url, toBase64Url } from "./base64";

/** Fresh per-user KDF salt. Public value -- safe to store and transmit. */
export function randomSalt(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(SALT_BYTES)));
}

/* -------------------------------- keys --------------------------------- */

export class DecryptError extends Error {}

/** 32 bytes of key material, base64url. Never sent to the server unwrapped. */
export type VaultKey = string;

/** A fresh vault key for a brand-new account. */
export function generateVaultKey(): VaultKey {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Whether this build can open an account that names `kdf`; null is PBKDF2. */
export function isKnownKdf(kdf: unknown): kdf is string | null {
  return kdf === null || kdf === ARGON2ID;
}

async function pbkdf2Master(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
): Promise<ArrayBuffer> {
  const pw = await crypto.subtle.importKey(
    "raw",
    enc.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  return crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    pw,
    256,
  );
}

async function hkdfSource(bits: ArrayBuffer): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", bits, "HKDF", false, [
    "deriveKey",
    "deriveBits",
  ]);
}

function hkdfParams(salt: Uint8Array<ArrayBuffer>, info: string) {
  return { name: "HKDF", hash: "SHA-256", salt, info: enc.encode(info) } as const;
}

export interface OpenedVault {
  /** Wraps and unwraps the vault key. Never touches clip content. */
  readonly kek: CryptoKey;
  /**
   * What the vault key is for an account that predates wrapping. Using it
   * keeps every previously stored clip decryptable.
   */
  readonly legacyVaultKey: VaultKey;
  /**
   * Proves knowledge of the passphrase to the server, which stores only
   * {@link authHashOf} of it. Required to replace the wrapped vault key, so a
   * device holding the vault key but not the passphrase cannot change it.
   *
   * A separate HKDF branch from the KEK: the server sees this value during a
   * rotation, and it opens nothing.
   */
  readonly authProof: string;
}

/**
 * Turn a passphrase into the key-encryption key.
 *
 * Intentionally slow (~0.5s). Runs the KDF once and returns both products, so
 * callers never pay for it twice.
 *
 * `kdf` is what the server says the account uses, always with the salt: a
 * passphrase change on another device may have moved it since enrolment.
 */
export async function openVault(
  passphrase: string,
  saltB64: string,
  kdf: string | null = null,
): Promise<OpenedVault> {
  if (!isKnownKdf(kdf)) {
    throw new Error("this account's passphrase needs a newer version of ClipSync -- update this device");
  }
  const salt = fromBase64Url(saltB64);
  const typed = passphrase.normalize("NFKC");
  const masterBits =
    kdf === ARGON2ID
      ? await (await import("./argon2id")).argon2idMaster(typed, salt)
      : await pbkdf2Master(typed, salt);
  const master = await hkdfSource(masterBits);

  const kek = await crypto.subtle.deriveKey(
    hkdfParams(salt, "clipsync:kek:v1"),
    master,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );

  const authBits = await crypto.subtle.deriveBits(
    hkdfParams(salt, "clipsync:auth:v1"),
    master,
    256,
  );

  return {
    kek,
    legacyVaultKey: toBase64Url(new Uint8Array(masterBits)),
    authProof: toBase64Url(new Uint8Array(authBits)),
  };
}

/**
 * What the server stores for a passphrase proof: SHA-256 of the proof string,
 * base64url -- the same digest the Worker uses for every credential at rest.
 */
export async function authHashOf(authProof: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(authProof));
  return toBase64Url(new Uint8Array(digest));
}

/** Which vault key a wrapped one is: whose, and of which epoch. */
export interface WrappedKeyContext {
  /** The account id. */
  account: string;
  epoch: number;
}

/** JSON, so that no id can run into the epoch. */
const boundKeyAad = ({ account, epoch }: WrappedKeyContext) =>
  enc.encode(JSON.stringify(["clipsync:wrapped-key:v2", account, epoch]));

/**
 * Seal the vault key for storage on the server, as a key that opens only for
 * the account and epoch it is for.
 *
 * Nothing calls this yet: a client must be able to read "k2." before any
 * other writes it (decisions §59).
 */
export async function wrapBoundVaultKey(
  kek: CryptoKey,
  vaultKey: VaultKey,
  context: WrappedKeyContext,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: boundKeyAad(context) },
    kek,
    fromBase64Url(vaultKey),
  );
  return `${BOUND_KEY_PREFIX}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
}

/** Seal the vault key for storage on the server. */
export async function wrapVaultKey(
  kek: CryptoKey,
  vaultKey: VaultKey,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    kek,
    fromBase64Url(vaultKey),
  );
  return `${WRAPPED_KEY_PREFIX}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
}

/**
 * Open a wrapped vault key. `context` is what the caller takes it for: a
 * "k2." one made for anything else does not open, and a "k1." one can't say.
 */
export async function unwrapVaultKey(
  kek: CryptoKey,
  wrapped: string,
  context: WrappedKeyContext,
): Promise<VaultKey> {
  const parts = wrapped.split(".");
  const bound = parts[0] === BOUND_KEY_PREFIX;
  if (parts.length !== 3 || !(bound || parts[0] === WRAPPED_KEY_PREFIX)) {
    throw new DecryptError("unsupported wrapped-key format");
  }
  try {
    const raw = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromBase64Url(parts[1]!),
        ...(bound ? { additionalData: boundKeyAad(context) } : {}),
      },
      kek,
      fromBase64Url(parts[2]!),
    );
    return toBase64Url(new Uint8Array(raw));
  } catch {
    throw new DecryptError("wrong passphrase");
  }
}

/** The keys that actually encrypt clips. Cheap -- no PBKDF2 here. */
export async function vaultKeysFrom(
  vaultKey: VaultKey,
  saltB64: string,
): Promise<VaultKeys> {
  const salt = fromBase64Url(saltB64);
  const source = await hkdfSource(fromBase64Url(vaultKey).buffer);

  const [encKey, dedupeKey] = await Promise.all([
    crypto.subtle.deriveKey(
      hkdfParams(salt, "clipsync:enc:v1"),
      source,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
    crypto.subtle.deriveKey(
      hkdfParams(salt, "clipsync:dedupe:v1"),
      source,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    ),
  ]);

  return { enc: encKey, dedupe: dedupeKey };
}

/**
 * Everything a device does with a vault key day to day, as keys that can't be
 * read out. What needs the vault key itself (handing it to a new device,
 * wrapping it) is left to whoever can open it with the passphrase.
 */
export async function lockVaultKey(vaultKey: VaultKey, saltB64: string): Promise<LockedVaultKey> {
  const [keys, voucher, chain] = await Promise.all([
    vaultKeysFrom(vaultKey, saltB64),
    voucherKey(vaultKey),
    chainKey(vaultKey),
  ]);
  return { ...keys, voucher, chain };
}

/** Whether `held` is `vaultKey`. A locked key can't be read, so it checks what the other vouches for. */
export async function isSameVaultKey(held: HeldVaultKey, vaultKey: VaultKey): Promise<boolean> {
  if (typeof held === "string") return held === vaultKey;
  const probe = { kind: "device", account: "", id: "", epoch: 0, publicKey: "" } as const;
  return verifyKeyVoucher(held, probe, await vouchForKey(vaultKey, probe));
}

/**
 * Passphrase straight to content keys, the pre-vault-key derivation.
 *
 * Retained because it defines what a migrated account's vault key has to be:
 * `openVault().legacyVaultKey` fed through {@link vaultKeysFrom} reproduces
 * exactly these keys.
 */
export async function deriveKeys(
  passphrase: string,
  saltB64: string,
): Promise<VaultKeys> {
  const { legacyVaultKey } = await openVault(passphrase, saltB64);
  return vaultKeysFrom(legacyVaultKey, saltB64);
}

/* ----------------------------- envelopes ------------------------------- */

/** Encrypt UTF-8 text into `v1.<iv>.<ciphertext>`. */
export async function encryptText(
  keys: VaultKeys,
  plaintext: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    keys.enc,
    enc.encode(plaintext),
  );
  return `${ENVELOPE_PREFIX}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
}

/**
 * Reverse of {@link encryptText}. Throws {@link DecryptError} on a malformed
 * envelope or a wrong passphrase -- the two are indistinguishable by design.
 */
export async function decryptText(
  keys: VaultKeys,
  envelope: string,
): Promise<string> {
  const parts = envelope.split(".");
  if (parts.length !== 3 || parts[0] !== ENVELOPE_PREFIX) {
    throw new DecryptError(`unsupported envelope format`);
  }
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(parts[1]!) },
      keys.enc,
      fromBase64Url(parts[2]!),
    );
    return dec.decode(pt);
  } catch {
    throw new DecryptError("cannot decrypt -- wrong passphrase or corrupt data");
  }
}

/* --------------------------- clip envelope v2 -------------------------- */

export const CLIP_ENVELOPE_V2 = "v2";

/**
 * What a v2 envelope says about its clip, authenticated with it. Readable by
 * the server (it knows all of this anyway), but bound to the ciphertext, so
 * the server cannot pass one clip off as another's copy, from another device,
 * at another time.
 */
export interface ClipHeader {
  /** The device that copied it. */
  device: string;
  /** When it was copied, by that device's clock, in ms. */
  copiedAt: number;
  /** The clip type, so text cannot be relabelled as anything else. */
  type: string;
}

interface WireHeader {
  d: string;
  t: number;
  k: string;
}

function clipAad(account: string, header: string): Uint8Array<ArrayBuffer> {
  // Copied into a plain ArrayBuffer: TextEncoder's result type varies with
  // the TypeScript lib, and WebCrypto's parameter type does not.
  return new Uint8Array(enc.encode(`clipsync:clip:v2:${account}:${header}`));
}

/**
 * Seal a clip payload as `v2.<header>.<iv>.<ciphertext>`, all base64url.
 *
 * AES-GCM's associated data is the account id and the header exactly as
 * encoded, so a changed byte in either -- or the envelope moved to another
 * account -- fails authentication like a wrong key.
 */
export async function sealClip(
  keys: VaultKeys,
  account: string,
  header: ClipHeader,
  payload: Uint8Array,
): Promise<string> {
  const wire: WireHeader = { d: header.device, t: header.copiedAt, k: header.type };
  const encodedHeader = toBase64Url(enc.encode(JSON.stringify(wire)));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: clipAad(account, encodedHeader) },
    keys.enc,
    new Uint8Array(payload),
  );
  return `${CLIP_ENVELOPE_V2}.${encodedHeader}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
}

/**
 * The header of a v2 envelope, unauthenticated -- for the server's
 * consistency checks. Clients use {@link openClip}, which authenticates it.
 * null for anything that is not a well-formed v2 envelope.
 */
export function peekClipHeader(envelope: string): ClipHeader | null {
  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== CLIP_ENVELOPE_V2) return null;
  try {
    const wire = JSON.parse(dec.decode(fromBase64Url(parts[1]!))) as Partial<WireHeader>;
    if (
      typeof wire.d !== "string" ||
      typeof wire.t !== "number" ||
      !Number.isSafeInteger(wire.t) ||
      typeof wire.k !== "string"
    ) {
      return null;
    }
    return { device: wire.d, copiedAt: wire.t, type: wire.k };
  } catch {
    return null;
  }
}

/** Reverse of {@link sealClip}: the authenticated header and the payload. */
export async function openClip(
  keys: VaultKeys,
  account: string,
  envelope: string,
): Promise<{ header: ClipHeader; payload: Uint8Array }> {
  const header = peekClipHeader(envelope);
  if (!header) throw new DecryptError("unsupported envelope format");
  const [, encodedHeader, iv, ct] = envelope.split(".") as [string, string, string, string];
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(iv), additionalData: clipAad(account, encodedHeader) },
      keys.enc,
      fromBase64Url(ct),
    );
    return { header, payload: new Uint8Array(pt) };
  } catch {
    throw new DecryptError("cannot decrypt -- wrong key, another account, or tampered data");
  }
}

/* ------------------------------ file blobs ----------------------------- */

/**
 * Images and files are encrypted under a key of their own, not the vault
 * key. The key travels inside the clip's v2 envelope, so a re-key re-seals
 * that envelope and never has to download and re-upload the file.
 *
 * Each chunk is `<12-byte iv><ciphertext>`, raw bytes. Its associated data
 * names the blob, the chunk's index and the chunk count, so the server can
 * neither reorder chunks, splice in another file's, nor cut a file short.
 */
export type BlobKey = string;

export function generateBlobKey(): BlobKey {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export function importBlobKey(key: BlobKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new Uint8Array(fromBase64Url(key)), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

function chunkAad(blobId: string, index: number, count: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(enc.encode(`clipsync:blob:v1:${blobId}:${index}:${count}`));
}

export async function sealChunk(
  key: CryptoKey,
  blobId: string,
  index: number,
  count: number,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: chunkAad(blobId, index, count) },
      key,
      new Uint8Array(plaintext),
    ),
  );
  const out = new Uint8Array(IV_BYTES + ct.length);
  out.set(iv);
  out.set(ct, IV_BYTES);
  return out;
}

export async function openChunk(
  key: CryptoKey,
  blobId: string,
  index: number,
  count: number,
  sealed: Uint8Array,
): Promise<Uint8Array> {
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: new Uint8Array(sealed.subarray(0, IV_BYTES)),
          additionalData: chunkAad(blobId, index, count),
        },
        key,
        new Uint8Array(sealed.subarray(IV_BYTES)),
      ),
    );
  } catch {
    throw new DecryptError(`chunk ${index} of ${blobId} does not open -- wrong key, order or file`);
  }
}

/** Hex SHA-256, for a file's integrity check and its dedupe tag. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Server-visible dedupe tag. An HMAC rather than a plain digest so that nobody
 * holding the database can confirm a guess at the clipboard contents.
 */
export async function dedupeHash(
  keys: VaultKeys,
  plaintext: string,
): Promise<string> {
  const mac = await crypto.subtle.sign(
    "HMAC",
    keys.dedupe,
    enc.encode(plaintext),
  );
  return toBase64Url(new Uint8Array(mac));
}

/** Cheap self-check that a passphrase matches an existing clip. */
export async function verifyKeys(
  keys: VaultKeys,
  sampleEnvelope: string,
): Promise<boolean> {
  try {
    await decryptText(keys, sampleEnvelope);
    return true;
  } catch {
    return false;
  }
}

export * from "./link";
export * from "./invite";
export * from "./device";
export * from "./locked";
export * from "./recovery";
export * from "./voucher";

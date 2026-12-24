/**
 * A vault key a page can use but not read out (decisions §20).
 *
 * Only the keys at the end of the hierarchy, each non-extractable and good
 * for one thing. Not the vault key as a non-extractable HKDF key, which
 * would look the same and protect nothing: whoever may derive from it may
 * derive an extractable copy of every key below it.
 */
export interface LockedVaultKey {
  /** AES-GCM-256, encrypts clipboard payloads. */
  readonly enc: CryptoKey;
  /** HMAC-SHA256, produces server-visible dedupe tags. */
  readonly dedupe: CryptoKey;
  /** HMAC-SHA256, makes and checks key vouchers (voucher.ts). */
  readonly voucher: CryptoKey;
  /** HMAC-SHA256, opens the next re-key's copy sealed from this key (device.ts). */
  readonly chain: CryptoKey;
}

/** A vault key as a device holds it: the 32 bytes, base64url, or locked. */
export type HeldVaultKey = string | LockedVaultKey;

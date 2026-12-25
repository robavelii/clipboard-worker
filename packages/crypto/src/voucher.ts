/**
 * Vouchers for public keys (decisions §56).
 *
 * A re-key seals the new vault key to public keys the server lists. A voucher
 * is how a device checks that such a key was published by something holding
 * the vault key, which the server never does:
 *
 *   voucher = "m1." + HMAC(HKDF(vaultKey, "clipsync:key-voucher:v1"),
 *                          [kind, account, id, epoch, publicKey])
 *
 * It says nothing about the vault key and can be stored anywhere.
 */

import { fromBase64Url, toBase64Url } from "./base64";
import type { HeldVaultKey } from "./locked";

export const KEY_VOUCHER_PREFIX = "m1";

export interface VouchedKey {
  kind: "device" | "recovery";
  /** The account id. */
  account: string;
  /** The device's id; empty for the account's recovery key. */
  id: string;
  /** The epoch of the vault key vouching. */
  epoch: number;
  /** Raw P-256 point, base64url. */
  publicKey: string;
}

export async function voucherKey(vaultKey: HeldVaultKey): Promise<CryptoKey> {
  if (typeof vaultKey !== "string") return vaultKey.voucher;
  const source = await crypto.subtle.importKey("raw", fromBase64Url(vaultKey), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: new TextEncoder().encode("clipsync:key-voucher:v1"),
    },
    source,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** JSON, so that no id can run into the next field. */
function message({ kind, account, id, epoch, publicKey }: VouchedKey) {
  return new TextEncoder().encode(JSON.stringify([kind, account, id, epoch, publicKey]));
}

/** Vouch, as a holder of `vaultKey`, that `key` is what it says. */
export async function vouchForKey(vaultKey: HeldVaultKey, key: VouchedKey): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", await voucherKey(vaultKey), message(key));
  return `${KEY_VOUCHER_PREFIX}.${toBase64Url(new Uint8Array(mac))}`;
}

/** Whether a holder of `vaultKey` vouched for exactly this key. False for a missing voucher. */
export async function verifyKeyVoucher(
  vaultKey: HeldVaultKey,
  key: VouchedKey,
  voucher: string | null | undefined,
): Promise<boolean> {
  const parts = voucher?.split(".") ?? [];
  if (parts.length !== 2 || parts[0] !== KEY_VOUCHER_PREFIX) return false;
  let mac: Uint8Array<ArrayBuffer>;
  try {
    mac = fromBase64Url(parts[1]!);
  } catch {
    return false;
  }
  return crypto.subtle.verify("HMAC", await voucherKey(vaultKey), mac, message(key));
}

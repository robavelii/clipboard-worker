/**
 * Long-term device keys, and sealing the vault key to them.
 *
 * Re-keying the vault means handing a fresh vault key to every device that
 * should keep reading the clipboard. Devices joined by link or invite never
 * learn the passphrase, so the passphrase-wrapped copy is no use to them;
 * each device instead holds a P-256 keypair from enrolment, and the device
 * running the re-key seals the new key to each one's public key. A revoked
 * device gets no copy.
 *
 *   sealed = "d2." + ephemeralPub + "." + iv + "." + AES-GCM(K, vaultKey)
 *   K = HKDF(ECDH(ephemeral, devicePub), salt = chainKey(previous vault key),
 *            "clipsync:device-seal:v2:<deviceId>:<epoch>:<devicePub>:<ephemeralPub>")
 *
 * The device id and epoch are in the key derivation because the server
 * stores these copies per device and epoch: binding them means it cannot hand
 * one device another's copy, or pass off an old epoch's key as the current
 * one. Both public keys are bound for the same reason as in ./link.ts.
 *
 * The salt comes from the vault key being replaced (decisions §60). Only a
 * device that held that one can make a copy that opens, and only a device
 * that held it can open one. The older "d1." is the same without a salt, and
 * devices no longer take it. The recovery key's copy is still a "d1.", having
 * no earlier key to go by.
 */

import { fromBase64Url, toBase64Url } from "./base64";
import type { HeldVaultKey } from "./locked";
import { createEcdhKeypair, CURVE, ecdhAesKey, type EcdhKeypair } from "./ecdh";

export const DEVICE_SEAL_PREFIX = "d1";
export const REKEY_SEAL_PREFIX = "d2";

const IV_BYTES = 12;

export type DeviceKeypair = EcdhKeypair;

/** A device keypair as written to a config file. Both base64url. */
export interface StoredDeviceKeypair {
  /** PKCS#8. Written only to files the device alone can read (0600). */
  privateKey: string;
  /** Raw uncompressed point. */
  publicKey: string;
}

export class DeviceSealError extends Error {}

/**
 * `extractable: true` where the key has to live in a file (the agent, the
 * tray); false where the platform can keep it, as IndexedDB does in a
 * browser -- there the page itself can never read the private key back.
 */
export function generateDeviceKeypair(
  extractable: boolean,
): Promise<DeviceKeypair> {
  return createEcdhKeypair(extractable);
}

export async function exportDeviceKeypair(
  keypair: DeviceKeypair,
): Promise<StoredDeviceKeypair> {
  const pkcs8 = (await crypto.subtle.exportKey(
    "pkcs8",
    keypair.privateKey,
  )) as ArrayBuffer;
  return {
    privateKey: toBase64Url(new Uint8Array(pkcs8)),
    publicKey: keypair.publicKey,
  };
}

export async function importDeviceKeypair(
  stored: StoredDeviceKeypair,
): Promise<DeviceKeypair> {
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    fromBase64Url(stored.privateKey),
    { name: "ECDH", namedCurve: CURVE },
    false,
    ["deriveBits"],
  );
  return { privateKey, publicKey: stored.publicKey };
}

function sealInfo(
  version: "v1" | "v2",
  deviceId: string,
  epoch: number,
  devicePublicKey: string,
  ephemeralPublicKey: string,
): string {
  return `clipsync:device-seal:${version}:${deviceId}:${epoch}:${devicePublicKey}:${ephemeralPublicKey}`;
}

/** What a "d2." copy takes from the vault key it replaces. */
export async function chainKey(previousKey: HeldVaultKey): Promise<CryptoKey> {
  if (typeof previousKey !== "string") return previousKey.chain;
  const source = await crypto.subtle.importKey("raw", fromBase64Url(previousKey), "HKDF", false, ["deriveKey"]);
  const info = new TextEncoder().encode("clipsync:rekey-from:v1");
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info },
    source,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
}

/** Who a copy is sealed to. */
export interface SealTarget {
  deviceId: string;
  publicKey: string;
}

async function seal(device: SealTarget, epoch: number, vaultKey: string, chain?: CryptoKey): Promise<string> {
  const ephemeral = await createEcdhKeypair(false);
  const key = await ecdhAesKey(
    ephemeral.privateKey,
    device.publicKey,
    sealInfo(chain ? "v2" : "v1", device.deviceId, epoch, device.publicKey, ephemeral.publicKey),
    chain,
  );
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, fromBase64Url(vaultKey));
  return [
    chain ? REKEY_SEAL_PREFIX : DEVICE_SEAL_PREFIX,
    ephemeral.publicKey,
    toBase64Url(iv),
    toBase64Url(new Uint8Array(ct)),
  ].join(".");
}

async function open(
  keypair: DeviceKeypair,
  deviceId: string,
  epoch: number,
  sealed: string,
  chain?: CryptoKey,
): Promise<string> {
  const parts = sealed.split(".");
  if (parts.length !== 4 || parts[0] !== (chain ? REKEY_SEAL_PREFIX : DEVICE_SEAL_PREFIX)) {
    throw new DeviceSealError("not a sealed vault key this device takes");
  }
  const [, ephemeralPublicKey, iv, ct] = parts as [string, string, string, string];
  try {
    const key = await ecdhAesKey(
      keypair.privateKey,
      ephemeralPublicKey,
      sealInfo(chain ? "v2" : "v1", deviceId, epoch, keypair.publicKey, ephemeralPublicKey),
      chain,
    );
    const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64Url(iv) }, key, fromBase64Url(ct));
    return toBase64Url(new Uint8Array(raw));
  } catch {
    throw new DeviceSealError("this sealed key is not for this device, or not for this epoch");
  }
}

/**
 * Seal `vaultKey` so that only `device`, and only as epoch `epoch`, can open
 * it, and only if it holds `previousKey`, the vault key of the epoch before.
 * The copy also proves it was made by a device that held that one.
 */
export async function sealVaultKeyForDevice(
  device: SealTarget,
  epoch: number,
  vaultKey: string,
  previousKey: HeldVaultKey,
): Promise<string> {
  return seal(device, epoch, vaultKey, await chainKey(previousKey));
}

/** `previousKey` is the vault key this device holds for the epoch before, if it does. */
export async function openVaultKeyForDevice(
  keypair: DeviceKeypair,
  deviceId: string,
  epoch: number,
  sealed: string,
  previousKey: HeldVaultKey | undefined,
): Promise<string> {
  if (!previousKey) throw new DeviceSealError("this sealed key follows one this device does not hold");
  return open(keypair, deviceId, epoch, sealed, await chainKey(previousKey));
}

/** The older form, which names no earlier key. For the recovery key only (./recovery.ts). */
export const sealAlone = (to: SealTarget, epoch: number, vaultKey: string) => seal(to, epoch, vaultKey);

export const openAlone = (keypair: DeviceKeypair, id: string, epoch: number, sealed: string) =>
  open(keypair, id, epoch, sealed);

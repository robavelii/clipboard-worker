/**
 * Re-keying the vault, and the device keys that make it reach every device.
 *
 * Shared by the agent, the web UI and the tray so the steps -- and the order
 * the server's guards expect them in -- exist once.
 */

import {
  authHashOf,
  DeviceSealError,
  generateVaultKey,
  openVault,
  openVaultKeyForDevice,
  sealForRecovery,
  sealVaultKeyForDevice,
  unwrapVaultKey,
  verifyKeyVoucher,
  vouchForKey,
  wrapVaultKey,
  type DeviceKeypair,
  type VouchedKey,
} from "@clipsync/crypto";
import {
  MAX_REENCRYPT_BATCH,
  type Device,
  type ReencryptItem,
} from "@clipsync/protocol";
import { ApiRequestError, type ApiClient } from "./index";
import { recoveryKeyOf, recoveryPublicKey } from "./recovery";
import {
  currentKey,
  readClip,
  ringKeysFrom,
  sealFile,
  sealText,
  withKey,
  type VaultRing,
} from "./ring";

/** A device's public key, as its voucher names it. */
function deviceKeyOf(account: string, deviceId: string, epoch: number, publicKey: string): VouchedKey {
  return { kind: "device", account, id: deviceId, epoch, publicKey };
}

/**
 * Register this device's public key so a re-key can seal to it, with a
 * voucher for it under the current vault key (decisions §56). Returns false
 * against a Worker that predates device keys, so a client can ship before the
 * server does.
 */
export async function registerDeviceKey(
  api: ApiClient,
  publicKey: string,
  { account, deviceId, ring }: { account: string; deviceId: string; ring: VaultRing },
): Promise<boolean> {
  const epoch = ring.current;
  const voucher = await vouchForKey(currentKey(ring), deviceKeyOf(account, deviceId, epoch, publicKey));
  try {
    await api.setDeviceKey({ publicKey, voucher, epoch });
    return true;
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 404) return false;
    throw err;
  }
}

/** The account moved to a key this device was not given a copy of. */
export class NoSealedKeyError extends Error {
  constructor(readonly epoch: number) {
    super(
      `the vault was re-keyed (epoch ${epoch}) without a copy for this device -- ` +
        "enrol it again with `clipsync link` or a fresh invite",
    );
  }
}

/**
 * Pick up a re-key: fetch this device's sealed copy of the current vault key
 * and add it to the ring, with those of any re-keys missed on the way, which
 * a "d2." copy can't be opened without. Returns the ring as it was when there is nothing
 * newer. Then vouches for this device's key under the new one, which the
 * device that ran the re-key may not have been able to do.
 */
export async function refreshVaultRing(
  api: ApiClient,
  keypair: DeviceKeypair | null,
  deviceId: string,
  ring: VaultRing,
  account: string,
): Promise<VaultRing> {
  const { epoch, sealed, earlier = [] } = await api.sealedVaultKey();
  if (ring.keys[String(epoch)]) return ring;
  if (!sealed || !keypair) throw new NoSealedKeyError(epoch);
  const missed = earlier.filter((copy) => copy.epoch > ring.current && copy.epoch < epoch);
  let next = ring;
  for (const copy of [...missed, { epoch, sealed }]) {
    try {
      const previousKey = next.keys[String(copy.epoch - 1)];
      next = withKey(next, copy.epoch, await openVaultKeyForDevice(keypair, deviceId, copy.epoch, copy.sealed, previousKey));
    } catch (err) {
      // Not one this device can open: sealed to a keypair it no longer has (a
      // browser that lost its IndexedDB, a config rewritten since), or not
      // from the key it holds. Only the last one has to open.
      if (!(err instanceof DeviceSealError)) throw err;
    }
  }
  if (next.current !== epoch) throw new NoSealedKeyError(epoch);
  // Best effort: the key is what matters, and each start registers it again.
  await registerDeviceKey(api, keypair.publicKey, { account, deviceId, ring: next }).catch(() => undefined);
  return next;
}

export interface ReencryptResult {
  /** Clips moved to the current key by this call. */
  reencrypted: number;
  /** Clips this device cannot read or verify, left where they were. */
  unreadable: number;
}

/**
 * Move every clip still under an older key to the current one.
 *
 * Safe to run again, and from any device holding the old keys: each write is
 * conditional on the clip still being where it was read, so a replay or a
 * device racing this one moves nothing twice. Passes repeat until one moves
 * nothing, because a clip bumped to the top mid-run lands behind the cursor.
 */
export interface VaultContext {
  /** The account id envelopes are bound to (credentials' userId). */
  account: string;
  kdfSalt: string;
  ring: VaultRing;
}

export async function reencryptHistory(
  api: ApiClient,
  { account, kdfSalt, ring }: VaultContext,
  onProgress?: (reencrypted: number) => void,
): Promise<ReencryptResult> {
  const keys = await ringKeysFrom(ring, kdfSalt);
  const unreadable = new Set<string>();
  let reencrypted = 0;

  for (let moved = -1; moved !== 0; ) {
    moved = 0;
    let before: string | number | undefined;
    do {
      const page = await api.listClips(MAX_REENCRYPT_BATCH, before, {
        epochBelow: ring.current,
      });
      const items: ReencryptItem[] = [];
      for (const clip of page.clips) {
        try {
          const opened = await readClip(keys, clip, account);
          // Kept as the device and time it was stored under. For a v1 clip
          // that is the server's word, which re-encryption now vouches for:
          // the price of upgrading history to authenticated envelopes.
          const copiedAt = opened.copiedAt ?? clip.createdAt;
          // An image or file's envelope holds its blob's key; re-sealing that
          // is the whole job -- the bytes in R2 stay as they are.
          const sealed =
            opened.file && clip.type !== "text"
              ? await sealFile(keys, account, clip.deviceId, clip.type, opened.file, copiedAt)
              : await sealText(keys, account, clip.deviceId, opened.text, copiedAt);
          items.push({
            id: clip.id,
            fromEpoch: clip.keyEpoch,
            envelope: sealed.envelope,
            contentHash: sealed.contentHash,
          });
        } catch {
          unreadable.add(clip.id);
        }
      }
      if (items.length) {
        const { updated } = await api.reencryptClips(items);
        moved += updated;
        reencrypted += updated;
        onProgress?.(reencrypted);
      }
      before = page.nextCursor ?? undefined;
    } while (before !== undefined);
  }

  return { reencrypted, unreadable: unreadable.size };
}

/** A device a re-key can seal to: one that has registered a public key. */
type KeyedDevice = Device & { publicKey: string };

/**
 * Who a re-key would give the new vault key to, for a person to look over
 * first, and who would have to be added again.
 */
export function rekeyRecipients(devices: Device[]): { receive: KeyedDevice[]; left: Device[] } {
  return {
    receive: devices.filter((d): d is KeyedDevice => Boolean(d.publicKey)),
    left: devices.filter((d) => !d.publicKey),
  };
}

export interface RekeyOptions {
  /**
   * The devices the person was shown and agreed to (decisions §58). The new
   * key goes to these and no others, whatever the server lists by then.
   */
  devices: Device[];
  /**
   * The rotation has landed and the ring now holds the new key. Store it
   * here: re-encryption can take a while, and a device that loses the new
   * key before it finishes has to fetch its sealed copy back.
   */
  onRotated?: (ring: VaultRing) => void | Promise<void>;
  onProgress?: (reencrypted: number) => void;
}

export interface RekeyResult extends ReencryptResult {
  ring: VaultRing;
  epoch: number;
  /** Active devices that got no copy of the new key: enrol them again. */
  unsealed: Device[];
}

/**
 * Move the account to a fresh vault key, then re-encrypt history under it.
 *
 * Needs the passphrase: the new key is wrapped under it, and the server
 * accepts the rotation only with its proof. Every device the person agreed to
 * gets the new key sealed to it, if it is still active and still has the
 * public key it had then. The other active ones are reported back.
 */
export async function rekeyVault(
  api: ApiClient,
  { account, kdfSalt, ring }: VaultContext,
  passphrase: string,
  { devices: agreed, onRotated, onProgress }: RekeyOptions,
): Promise<RekeyResult> {
  const { wrappedVaultKey, keyEpoch, kdf } = await api.vaultKey();
  if (!wrappedVaultKey) {
    throw new Error("this account has no wrapped vault key yet -- unlock it once first");
  }
  if (keyEpoch !== ring.current) {
    throw new Error(
      `this device is on epoch ${ring.current} but the vault is at ${keyEpoch} -- ` +
        "it has missed a re-key; restart it to pick the key up first",
    );
  }

  // A wrong passphrase fails here, locally, before anything is sent.
  const opened = await openVault(passphrase, kdfSalt, kdf);
  if ((await unwrapVaultKey(opened.kek, wrappedVaultKey, { account, epoch: keyEpoch })) !== currentKey(ring)) {
    throw new Error("the passphrase opens a different vault key than this device holds");
  }
  const authHash = await authHashOf(opened.authProof);
  // Accounts from before passphrase proofs register one first. Best effort:
  // a conflict surfaces as the rotation's own refusal.
  await api.claimVaultAuth(authHash).catch(() => undefined);

  const { devices } = await api.devices();
  const newKey = generateVaultKey();
  const toEpoch = keyEpoch + 1;
  // A key vouched for under the old vault key is vouched for under the new
  // one, so a device that is offline now still checks out at the next re-key.
  const revouch = async (key: VouchedKey, voucher: string | null | undefined): Promise<{ voucher?: string }> =>
    (await verifyKeyVoucher(currentKey(ring), key, voucher))
      ? { voucher: await vouchForKey(newKey, { ...key, epoch: toEpoch }) }
      : {};
  const agreedKeys = new Map(agreed.map((d) => [d.id, d.publicKey]));
  const sealedKeys = await Promise.all(
    rekeyRecipients(devices)
      .receive.filter((d) => agreedKeys.get(d.id) === d.publicKey)
      .map(async (d) => ({
        deviceId: d.id,
        sealed: await sealVaultKeyForDevice(
          { deviceId: d.id, publicKey: d.publicKey },
          toEpoch,
          newKey,
        ),
        ...(await revouch(deviceKeyOf(account, d.id, keyEpoch, d.publicKey), d.keyVoucher)),
      })),
  );

  // The recovery key, if there is one, is sealed the new key too (decisions §48).
  const recovery = await recoveryPublicKey(api);
  const recoverySealed = recovery ? await sealForRecovery(recovery.publicKey, account, toEpoch, newKey) : undefined;
  const recoveryVoucher = recovery
    ? (await revouch(recoveryKeyOf(account, keyEpoch, recovery.publicKey), recovery.voucher)).voucher
    : undefined;

  const rotated = await api.rotateVault({
    fromEpoch: keyEpoch,
    authProof: opened.authProof,
    authHash,
    wrappedVaultKey: await wrapVaultKey(opened.kek, newKey),
    sealedKeys,
    ...(recoverySealed ? { recoverySealed } : {}),
    ...(recoveryVoucher ? { recoveryVoucher } : {}),
  });

  const next = withKey(ring, rotated.epoch, newKey);
  await onRotated?.(next);
  const history = await reencryptHistory(api, { account, kdfSalt, ring: next }, onProgress);
  return {
    ...history,
    ring: next,
    epoch: rotated.epoch,
    unsealed: devices.filter((d) => rotated.unsealed.includes(d.id)),
  };
}

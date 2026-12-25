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
  openVaultKeyForDevice,
  sealForRecovery,
  sealVaultKeyForDevice,
  verifyKeyVoucher,
  vouchForKey,
  wrapVaultKey,
  type DeviceKeypair,
  type HeldVaultKey,
  type VaultKey,
  type VouchedKey,
} from "@clipsync/crypto";
import {
  MAX_REENCRYPT_BATCH,
  type Device,
  type ReencryptItem,
} from "@clipsync/protocol";
import { ApiRequestError, type ApiClient } from "./index";
import { recoveryKeyOf, recoveryPublicKey } from "./recovery";
import { openHeldVault, type VaultContext } from "./vault";
import {
  currentKey,
  readClip,
  ringKeysFrom,
  sealFile,
  sealText,
  withKey,
  type VaultRing,
} from "./ring";

export type { VaultContext } from "./vault";

/**
 * Turns a new vault key into the form this device holds its keys in. Needed
 * only by one that holds them locked, which must not keep the key itself.
 */
export type Keep<K> = (vaultKey: VaultKey) => K | Promise<K>;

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
  { account, deviceId, ring }: { account: string; deviceId: string; ring: VaultRing<HeldVaultKey> },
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
 * and add it to the ring, with those of any re-keys missed on the way: each
 * copy opens only with the key before it. Returns the ring as it was when
 * there is nothing newer.
 *
 * `store`, for a device that must not leave its copies on the server, saves
 * the ring; if it resolves true, they are deleted (decisions §20). It is
 * called only while there are some, even when the ring is not new.
 */
export function refreshVaultRing(
  api: ApiClient,
  keypair: DeviceKeypair | null,
  deviceId: string,
  ring: VaultRing,
  account: string,
): Promise<VaultRing>;
export function refreshVaultRing<K extends HeldVaultKey>(
  api: ApiClient,
  keypair: DeviceKeypair | null,
  deviceId: string,
  ring: VaultRing<K>,
  account: string,
  keep: Keep<K>,
  store?: (ring: VaultRing<K>) => Promise<boolean>,
): Promise<VaultRing<K>>;
export async function refreshVaultRing<K extends HeldVaultKey>(
  api: ApiClient,
  keypair: DeviceKeypair | null,
  deviceId: string,
  ring: VaultRing<K>,
  account: string,
  keep: Keep<K> = (vaultKey) => vaultKey as K,
  store?: (ring: VaultRing<K>) => Promise<boolean>,
): Promise<VaultRing<K>> {
  const { epoch, sealed, earlier = [] } = await api.sealedVaultKey();
  // Best effort: a server from before this has no such route, and what stays
  // is asked about again at the next start.
  const collected = async (held: VaultRing<K>) => {
    if (store && (sealed || earlier.length) && (await store(held))) {
      await api.forgetSealedKeys(epoch).catch(() => undefined);
    }
    return held;
  };
  if (ring.keys[String(epoch)]) return collected(ring);
  if (!sealed || !keypair) throw new NoSealedKeyError(epoch);
  const missed = earlier.filter((copy) => copy.epoch > ring.current && copy.epoch < epoch);
  let next = ring;
  for (const copy of [...missed, { epoch, sealed }]) {
    try {
      const previousKey = next.keys[String(copy.epoch - 1)];
      const opened = await openVaultKeyForDevice(keypair, deviceId, copy.epoch, copy.sealed, previousKey);
      next = withKey(next, copy.epoch, await keep(opened));
    } catch (err) {
      // Not one this device can open: sealed to a keypair it no longer has (a
      // browser that lost its IndexedDB, a config rewritten since), or not
      // from the key it holds. The last one then doesn't open either.
      if (!(err instanceof DeviceSealError)) throw err;
    }
  }
  if (next.current !== epoch) throw new NoSealedKeyError(epoch);
  // Best effort: the key is what matters, and each start registers it again.
  await registerDeviceKey(api, keypair.publicKey, { account, deviceId, ring: next }).catch(() => undefined);
  return collected(next);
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
export async function reencryptHistory(
  api: ApiClient,
  { account, kdfSalt, ring }: VaultContext<HeldVaultKey>,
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
 * first, and who it would leave out. A device's key counts only with a
 * voucher from the current vault key (decisions §56). One that is left out
 * for want of it publishes a voucher the next time it runs.
 */
export async function rekeyRecipients(
  devices: Device[],
  { account, ring }: Pick<VaultContext<HeldVaultKey>, "account" | "ring">,
): Promise<{ receive: KeyedDevice[]; left: Device[] }> {
  const held = currentKey(ring);
  const vouched = await Promise.all(
    devices.map(
      async (d) =>
        Boolean(d.publicKey) &&
        verifyKeyVoucher(held, deviceKeyOf(account, d.id, ring.current, d.publicKey!), d.keyVoucher),
    ),
  );
  return {
    receive: devices.filter((d, i): d is KeyedDevice => vouched[i]!),
    left: devices.filter((_, i) => !vouched[i]),
  };
}

/** The account's recovery key has no voucher, so it may not be the owner's. */
export class UnknownRecoveryKeyError extends Error {
  constructor() {
    super(
      "this device can't check that the account's recovery key is yours (it may have been made by an older version) -- " +
        "make a new recovery key, then re-key: Settings > Security in the web app, or `clipsync recovery new`",
    );
  }
}

export interface RekeyOptions<K extends HeldVaultKey = VaultKey> {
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
  onRotated?: (ring: VaultRing<K>) => void | Promise<void>;
  onProgress?: (reencrypted: number) => void;
}

export interface RekeyResult<K extends HeldVaultKey = VaultKey> extends ReencryptResult {
  ring: VaultRing<K>;
  epoch: number;
  /** Active devices that got no copy of the new key: enrol them again. */
  unsealed: Device[];
}

/**
 * Move the account to a fresh vault key, then re-encrypt history under it.
 *
 * Needs the passphrase: the new key is wrapped under it, and the server
 * accepts the rotation only with its proof. Every device the person agreed to
 * gets the new key sealed to it, if it is still active, still has the public
 * key it had then, and that key is vouched for. The other active ones are
 * reported back. A recovery key without a voucher stops the re-key, before
 * anything is sent: the new key must not go to it, and leaving it behind
 * unsaid would cost the owner their way back in.
 */
export function rekeyVault(
  api: ApiClient,
  context: VaultContext,
  passphrase: string,
  options: RekeyOptions,
): Promise<RekeyResult>;
export function rekeyVault<K extends HeldVaultKey>(
  api: ApiClient,
  context: VaultContext<K>,
  passphrase: string,
  options: RekeyOptions<K> & { keep: Keep<K> },
): Promise<RekeyResult<K>>;
export async function rekeyVault<K extends HeldVaultKey>(
  api: ApiClient,
  { account, kdfSalt, ring }: VaultContext<K>,
  passphrase: string,
  { devices: agreed, onRotated, onProgress, keep = (vaultKey) => vaultKey as K }: RekeyOptions<K> & { keep?: Keep<K> },
): Promise<RekeyResult<K>> {
  // A wrong passphrase fails here, locally, before anything is sent.
  const { opened, vaultKey, keyEpoch } = await openHeldVault(api, { account, kdfSalt, ring }, passphrase);
  const recovery = await recoveryPublicKey(api);
  if (
    recovery &&
    !(await verifyKeyVoucher(vaultKey, recoveryKeyOf(account, keyEpoch, recovery.publicKey), recovery.voucher))
  ) {
    throw new UnknownRecoveryKeyError();
  }

  const authHash = await authHashOf(opened.authProof);
  // Accounts from before passphrase proofs register one first. Best effort:
  // a conflict surfaces as the rotation's own refusal.
  await api.claimVaultAuth(authHash).catch(() => undefined);

  const { devices } = await api.devices();
  const newKey = generateVaultKey();
  const toEpoch = keyEpoch + 1;
  const agreedKeys = new Map(agreed.map((d) => [d.id, d.publicKey]));
  const { receive } = await rekeyRecipients(devices, { account, ring });
  // Each key is vouched for again under the new vault key, so a device that
  // is offline now still checks out at the next re-key.
  const sealedKeys = await Promise.all(
    receive
      .filter((d) => agreedKeys.get(d.id) === d.publicKey)
      .map(async (d) => ({
        deviceId: d.id,
        sealed: await sealVaultKeyForDevice({ deviceId: d.id, publicKey: d.publicKey }, toEpoch, newKey, vaultKey),
        voucher: await vouchForKey(newKey, deviceKeyOf(account, d.id, toEpoch, d.publicKey)),
      })),
  );

  // The recovery key, if there is one, is sealed the new key too (decisions §48).
  const forRecovery = recovery && {
    recoverySealed: await sealForRecovery(recovery.publicKey, account, toEpoch, newKey),
    recoveryVoucher: await vouchForKey(newKey, recoveryKeyOf(account, toEpoch, recovery.publicKey)),
  };

  const rotated = await api.rotateVault({
    fromEpoch: keyEpoch,
    authProof: opened.authProof,
    authHash,
    wrappedVaultKey: await wrapVaultKey(opened.kek, newKey, { account, epoch: toEpoch }),
    sealedKeys,
    ...(forRecovery ?? {}),
  });

  const next = withKey(ring, rotated.epoch, await keep(newKey));
  await onRotated?.(next);
  const history = await reencryptHistory(api, { account, kdfSalt, ring: next }, onProgress);
  return {
    ...history,
    ring: next,
    epoch: rotated.epoch,
    unsealed: devices.filter((d) => rotated.unsealed.includes(d.id)),
  };
}

/**
 * Browser-side session state.
 *
 * Three stores on purpose:
 *   - credentials in localStorage, so the browser stays a paired device;
 *   - the vault keys in IndexedDB, for this tab or, if the device opts in,
 *     every tab (vaultStore.ts, {@link cacheRing});
 *   - this device's keypair in IndexedDB, so a re-key can seal the new vault
 *     key to it.
 * Both kinds of key are non-extractable: the page can use them but never read
 * them back, so nothing in the page can copy them out. What needs the vault
 * key itself, such as adding a device, asks for the passphrase, which is
 * never stored and never sent anywhere.
 */

import type { Credentials } from "@clipsync/protocol";
import { generateDeviceKeypair, lockVaultKey, type DeviceKeypair, type VaultKey } from "@clipsync/crypto";
import { unlockVault } from "@clipsync/client/vault";
import { NoSealedKeyError, refreshVaultRing, registerDeviceKey } from "@clipsync/client/rekey";
import { ringOf, withKey, type LockedRing, type VaultRing } from "@clipsync/client/ring";
import type { ApiClient } from "@clipsync/client";
import { forgetRing, isKept, loadRing, saveRing, shareRing } from "./vaultStore";

export { sweepClosedTabs } from "./vaultStore";

const CREDS_KEY = "clipsync.credentials";
/** The vault keys by epoch, as a VaultRing in JSON, written by builds from before they were locked. */
const RING_KEY = "clipsync.vaultRing";
/** A single vault key, written by builds from before key epochs. */
const LEGACY_KEY = "clipsync.vaultKey";

export function loadCredentials(): Credentials | null {
  const raw = localStorage.getItem(CREDS_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Credentials;
  } catch {
    localStorage.removeItem(CREDS_KEY);
    return null;
  }
}

export function saveCredentials(creds: Credentials): void {
  localStorage.setItem(CREDS_KEY, JSON.stringify(creds));
}

export function clearSession(): void {
  const creds = loadCredentials();
  localStorage.removeItem(CREDS_KEY);
  forgetVaultKey();
  if (creds) void forgetDeviceKey(creds.deviceId);
}

/** What an older version stored in the clear, wherever it is. */
function plainRing(): VaultRing | null {
  for (const store of [sessionStorage, localStorage]) {
    try {
      const ring = JSON.parse(store.getItem(RING_KEY) ?? "null") as VaultRing | null;
      if (typeof ring?.current === "number" && ring.keys?.[String(ring.current)]) return ring;
    } catch {
      /* not one of ours */
    }
  }
  // Cached before key epochs existed, which makes it the epoch-0 key.
  const legacy = sessionStorage.getItem(LEGACY_KEY) ?? localStorage.getItem(LEGACY_KEY);
  return legacy ? ringOf(legacy, 0) : null;
}

function wipePlain(): void {
  for (const store of [sessionStorage, localStorage]) {
    store.removeItem(RING_KEY);
    store.removeItem(LEGACY_KEY);
  }
}

/** The new keys of a ring, in the only form this browser keeps. */
export const keepLocked = ({ kdfSalt }: Pick<Credentials, "kdfSalt">) => (vaultKey: VaultKey) => lockVaultKey(vaultKey, kdfSalt);

let moving: Promise<LockedRing | null> | null = null;

/** The vault keys kept for this device, if it is unlocked. */
export function cachedRing(creds: Pick<Credentials, "deviceId" | "kdfSalt">): Promise<LockedRing | null> {
  return (moving ??= (async () => {
    const plain = plainRing();
    if (!plain) return loadRing();
    const lock = keepLocked(creds);
    const keys = await Promise.all(Object.entries(plain.keys).map(async ([epoch, key]) => [epoch, await lock(key)] as const));
    const ring: LockedRing = { current: plain.current, keys: Object.fromEntries(keys) };
    // Wiped only once the locked keys are safe: this may be the only copy.
    if (await saveRing(ring, creds.deviceId, isPersisted())) wipePlain();
    return ring;
  })().finally(() => (moving = null)));
}

export function isPersisted(): boolean {
  return isKept() || localStorage.getItem(RING_KEY) !== null || localStorage.getItem(LEGACY_KEY) !== null;
}

/**
 * Keep the keys for this device: for this tab, or with `persist` for every
 * tab until told otherwise. That is a real weakening -- anyone who can unlock
 * the phone can then read the clipboard history -- but sharing into ClipSync
 * opens a *new* tab every time, so without it the share sheet would demand
 * the passphrase on every use and nobody would use it. Offered as an explicit
 * choice rather than a default. Left out, the keys stay wherever they already
 * are.
 */
export async function cacheRing(
  ring: LockedRing,
  { deviceId }: Pick<Credentials, "deviceId">,
  persist = isPersisted(),
): Promise<void> {
  await saveRing(ring, deviceId, persist);
  wipePlain();
}

export function forgetVaultKey(): void {
  wipePlain();
  forgetRing();
}

/**
 * Expensive: runs the KDF, then unwraps or migrates the vault key.
 *
 * Fetches the wrapped key rather than trusting the one from enrolment: a
 * passphrase change or a re-key since then replaced it. Keys already cached
 * stay in the ring, so a device that missed a re-key keeps reading clips
 * not yet moved to the new key.
 */
export async function unlockWithPassphrase(
  api: ApiClient,
  passphrase: string,
  creds: Credentials,
  persist?: boolean,
): Promise<LockedRing> {
  const current = await api.vaultKey().catch(() => null);
  const { vaultKey } = await unlockVault(api, passphrase, { ...creds, ...current });
  const epoch = current?.keyEpoch ?? creds.keyEpoch ?? 0;
  const held = await cachedRing(creds);
  const locked = await lockVaultKey(vaultKey, creds.kdfSalt);
  const ring = held ? withKey(held, epoch, locked) : ringOf(locked, epoch);
  await cacheRing(ring, creds, persist);
  return ring;
}

/** A key received on enrolment (invite, link): the only one this device holds. */
export async function cacheEnrolmentKey(
  vaultKey: VaultKey,
  creds: Pick<Credentials, "deviceId" | "kdfSalt" | "keyEpoch">,
  persist?: boolean,
): Promise<LockedRing> {
  const ring = ringOf(await lockVaultKey(vaultKey, creds.kdfSalt), creds.keyEpoch ?? 0);
  await cacheRing(ring, creds, persist);
  return ring;
}

/* ------------------------------ device key ------------------------------ */

const DB_NAME = "clipsync";
const STORE = "deviceKeys";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = run(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/**
 * This device's keypair, created on first use. Keyed by device id, so
 * enrolling the browser again starts a fresh one.
 */
async function deviceKeypair(deviceId: string): Promise<DeviceKeypair> {
  const stored = await withStore<DeviceKeypair | undefined>("readonly", (s) =>
    s.get(deviceId),
  );
  if (stored) return stored;
  const created = await generateDeviceKeypair(false);
  await withStore("readwrite", (s) => s.put(created, deviceId));
  return created;
}

async function forgetDeviceKey(deviceId: string): Promise<void> {
  await withStore("readwrite", (s) => s.delete(deviceId)).catch(() => undefined);
}

/**
 * Register this browser's device key (idempotent), then pick up any re-key
 * it missed. Returns the ring to use, cached. Throws NoSealedKeyError when a
 * re-key left this device out; a passphrase unlock is then the way back.
 *
 * Once every tab has the new key the server's copy is deleted, so that a
 * script that gets into the page later has none to open (decisions §20).
 *
 * A browser without IndexedDB (some private modes) registers nothing and so
 * gets no sealed copy; it too falls back to the passphrase.
 */
export async function syncRing(
  api: ApiClient,
  { deviceId, userId, kdfSalt }: Pick<Credentials, "deviceId" | "userId" | "kdfSalt">,
  ring: LockedRing,
): Promise<LockedRing> {
  let keypair: DeviceKeypair | null = null;
  try {
    keypair = await deviceKeypair(deviceId);
    await registerDeviceKey(api, keypair.publicKey, { account: userId, deviceId, ring });
  } catch (err) {
    if (keypair) throw err; // the network, not IndexedDB
  }
  const refresh = (held: LockedRing) =>
    refreshVaultRing(api, keypair, deviceId, held, userId, keepLocked({ kdfSalt }), async (all) => {
      await cacheRing(all, { deviceId });
      return shareRing(all, deviceId).catch(() => false);
    });
  let next: LockedRing;
  try {
    next = await refresh(ring);
  } catch (err) {
    // Another tab may have collected it, and left it in this one's entry.
    const stored = err instanceof NoSealedKeyError ? await loadRing() : null;
    if (!stored || stored.current <= ring.current) throw err;
    next = await refresh({ current: stored.current, keys: { ...ring.keys, ...stored.keys } });
  }
  if (next !== ring) await cacheRing(next, { deviceId });
  return next;
}

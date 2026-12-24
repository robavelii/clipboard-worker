/**
 * Where a browser keeps its vault keys (decisions §20).
 *
 * They are CryptoKeys, which only IndexedDB can store, and IndexedDB belongs
 * to the whole browser. So each entry has an id, and whoever knows the id may
 * use it: a tab, which has it in its sessionStorage, or every tab, when it is
 * in localStorage because the person chose to stay unlocked.
 *
 * sessionStorage goes with its tab but the entry does not, so each tab holds
 * a lock named after its entry, and an entry nobody holds is deleted: by the
 * service worker (public/sw.js, which must use the same names) seconds after
 * a tab closes, and by the next page to open in case that one never ran.
 */

import type { LockedRing } from "@clipsync/client/ring";

const DB = "clipsync-vault";
const RINGS = "rings";
const ID_KEY = "clipsync.vaultId";
const lockName = (id: string) => `clipsync-vault:${id}`;

interface Entry {
  ring: LockedRing;
  /** The device whose keys these are: a tab may have been paired as another. */
  device: string;
  /** For every tab, until told otherwise; not only the one that made it. */
  kept: boolean;
}

/** This page's keys, in a browser that can't store them (some private modes). */
let unstored: LockedRing | null = null;

async function withRings<T>(mode: IDBTransactionMode, run: (rings: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(RINGS);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(RINGS, mode);
      const req = run(tx.objectStore(RINGS));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/* The lock that says this tab is still here. The browser drops it with the page. */
let holding: { id: string; release: () => void } | null = null;

function hold(id: string): void {
  if (holding?.id === id || !navigator.locks) return;
  holding?.release();
  // Shared: a duplicated tab has the same id.
  void navigator.locks
    .request(lockName(id), { mode: "shared" }, () => new Promise<void>((release) => (holding = { id, release })))
    .catch(() => undefined);
}

export function isKept(): boolean {
  return localStorage.getItem(ID_KEY) !== null;
}

export async function loadRing(): Promise<LockedRing | null> {
  if (unstored) return unstored;
  for (const store of [sessionStorage, localStorage]) {
    const id = store.getItem(ID_KEY);
    if (!id) continue;
    if (store === sessionStorage) hold(id);
    const entry = await withRings<Entry | undefined>("readonly", (rings) => rings.get(id)).catch(() => undefined);
    if (entry) return entry.ring;
  }
  return null;
}

/** Store `ring` in place of what this tab had. False if the browser can't. */
export async function saveRing(ring: LockedRing, device: string, kept: boolean): Promise<boolean> {
  const store = kept ? localStorage : sessionStorage;
  const id = store.getItem(ID_KEY) ?? crypto.randomUUID();
  // Before the entry, so that no clean-up sees one that nobody holds.
  if (!kept) hold(id);
  try {
    await withRings("readwrite", (rings) => rings.put({ ring, device, kept } satisfies Entry, id));
  } catch {
    forgetRing();
    unstored = ring;
    return false;
  }
  unstored = null;
  const other = kept ? sessionStorage : localStorage;
  const replaced = other.getItem(ID_KEY);
  store.setItem(ID_KEY, id);
  other.removeItem(ID_KEY);
  if (replaced) await remove(replaced);
  return true;
}

/**
 * Give this device's other tabs the keys in `ring` that they lack: one that is
 * asleep would otherwise find that the server's copy has been deleted. In one
 * transaction, so a tab saving its own at that moment loses nothing. False if
 * this tab's own keys aren't in the store, and so are only in its memory.
 */
export async function shareRing(ring: LockedRing, device: string): Promise<boolean> {
  const own = sessionStorage.getItem(ID_KEY) ?? localStorage.getItem(ID_KEY);
  let stored = false;
  await withRings("readwrite", (rings) => {
    const all = rings.openCursor();
    all.onsuccess = () => {
      const at = all.result;
      if (!at) return;
      const entry = at.value as Entry;
      if (entry.device === device) {
        const keys = { ...ring.keys, ...entry.ring.keys };
        at.update({ ...entry, ring: { current: Math.max(ring.current, entry.ring.current), keys } } satisfies Entry);
        stored ||= at.key === own;
      }
      at.continue();
    };
    return all;
  });
  return stored;
}

/** Nothing can load the ring once this returns; its entry goes just after. */
export function forgetRing(): void {
  unstored = null;
  for (const store of [sessionStorage, localStorage]) {
    const id = store.getItem(ID_KEY);
    store.removeItem(ID_KEY);
    if (id) void remove(id);
  }
}

async function remove(id: string): Promise<void> {
  await withRings("readwrite", (rings) => rings.delete(id)).catch(() => undefined);
  if (holding?.id === id) {
    holding.release();
    holding = null;
  }
}

/**
 * Delete what closed tabs left. A tab that is reloading holds no lock for a
 * moment, so an entry goes only if nobody holds it twice, `wait` ms apart.
 */
export async function sweepClosedTabs(wait = 10_000): Promise<void> {
  if (!navigator.locks) return;
  const abandoned = async () => {
    const [ids, entries, { held = [] }] = await Promise.all([
      withRings("readonly", (rings) => rings.getAllKeys()),
      withRings<Entry[]>("readonly", (rings) => rings.getAll()),
      navigator.locks.query(),
    ]);
    const names = new Set(held.map((lock) => lock.name));
    return ids.filter((id, i) => !entries[i]?.kept && !names.has(lockName(String(id)))).map(String);
  };
  const before = new Set(await abandoned());
  if (before.size === 0) return;
  await new Promise((done) => setTimeout(done, wait));
  for (const id of await abandoned()) if (before.has(id)) await remove(id);
}

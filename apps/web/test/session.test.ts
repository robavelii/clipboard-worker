import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateVaultKey, isSameVaultKey, sealVaultKeyForDevice, type LockedVaultKey } from "@clipsync/crypto";
import type { ApiClient } from "@clipsync/client";
import { currentKey } from "@clipsync/client/ring";
import type { Credentials } from "@clipsync/protocol";

/** What a browser keeps of the vault key, and for how long (decisions §20). */

class Store {
  map = new Map<string, string>();
  getItem = (k: string) => this.map.get(k) ?? null;
  setItem = (k: string, v: string) => void this.map.set(k, v);
  removeItem = (k: string) => void this.map.delete(k);
}
/** The names of locks some open tab holds. */
let locks: Map<string, number>;
const drop = (name: string) => {
  const left = locks.get(name)! - 1;
  if (left > 0) locks.set(name, left);
  else locks.delete(name);
};
const navigatorStub = {
  locks: {
    request: async (name: string, _opts: object, run: () => Promise<void>) => {
      locks.set(name, (locks.get(name) ?? 0) + 1);
      await run().finally(() => drop(name));
    },
    query: async () => ({ held: [...locks.keys()].map((name) => ({ name })) }),
  },
};

const creds = { userId: "usr_1", deviceId: "dev_1", token: "t", kdfSalt: "c2FsdHNhbHRzYWx0c2FsdA" } as Credentials;
let local: Store;

type Session = typeof import("../src/session");
/** A tab with its own sessionStorage; pass one to reload that tab. */
async function tab(session = new Store()): Promise<Session & { session: Store }> {
  vi.stubGlobal("sessionStorage", session);
  vi.stubGlobal("localStorage", local);
  vi.resetModules();
  return { ...(await import("../src/session")), session };
}
/** Every tab went away: a reload, a close, or the browser quitting. */
const closeTabs = () => locks.clear();

async function entries(): Promise<unknown[]> {
  const db = await new Promise<IDBDatabase>((done, fail) => {
    const req = indexedDB.open("clipsync-vault", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("rings");
    req.onsuccess = () => done(req.result);
    req.onerror = () => fail(req.error);
  });
  const all = await new Promise<unknown[]>((done) => {
    const req = db.transaction("rings").objectStore("rings").getAll();
    req.onsuccess = () => done(req.result);
  });
  db.close();
  return all;
}

const everythingStored = (session: Store) => JSON.stringify([...local.map, ...session.map]);

beforeEach(async () => {
  vi.unstubAllGlobals();
  locks = new Map();
  local = new Store();
  vi.stubGlobal("navigator", navigatorStub);
  await new Promise((done) => (indexedDB.deleteDatabase("clipsync-vault").onsuccess = done));
});

describe("the vault key in a browser", () => {
  for (const persist of [false, true]) {
    it(`is stored only as keys that can't be read out (${persist ? "kept" : "this tab"})`, async () => {
      const vaultKey = generateVaultKey();
      const page = await tab();
      await page.cacheEnrolmentKey(vaultKey, creds, persist);
      expect(everythingStored(page.session)).not.toContain(vaultKey);
      const [entry] = (await entries()) as [{ ring: { keys: Record<string, LockedVaultKey> } }];
      const stored = Object.values(entry.ring.keys["0"]!);
      expect(stored).toHaveLength(4);
      for (const key of stored) expect(key).toMatchObject({ extractable: false });

      closeTabs();
      const reloaded = await tab(page.session);
      expect(await isSameVaultKey(currentKey((await reloaded.cachedRing(creds))!), vaultKey)).toBe(true);
      expect(reloaded.isPersisted()).toBe(persist);
    });
  }

  it("opens in a new tab only if it was kept", async () => {
    await (await tab()).cacheEnrolmentKey(generateVaultKey(), creds, false);
    expect(await (await tab()).cachedRing(creds)).toBeNull();
    await (await tab()).cacheEnrolmentKey(generateVaultKey(), creds, true);
    expect(await (await tab()).cachedRing(creds)).not.toBeNull();
  });

  it("is gone the moment it is forgotten", async () => {
    const page = await tab();
    await page.cacheEnrolmentKey(generateVaultKey(), creds, true);
    page.forgetVaultKey();
    expect(await page.cachedRing(creds)).toBeNull();
    await vi.waitFor(async () => expect(await entries()).toEqual([]));
  });

  it("moves when a browser starts or stops keeping it", async () => {
    const page = await tab();
    const ring = await page.cacheEnrolmentKey(generateVaultKey(), creds, false);
    await page.cacheRing(ring, creds, true);
    expect(page.isPersisted()).toBe(true);
    expect(await entries()).toHaveLength(1);
    await page.cacheRing(ring, creds, false);
    expect(page.isPersisted()).toBe(false);
    expect(await entries()).toHaveLength(1);
    expect(await page.cachedRing(creds)).not.toBeNull();
  });
});

describe("a key an older version stored in the clear", () => {
  for (const [name, stored] of [
    ["clipsync.vaultRing", (k: string) => JSON.stringify({ current: 2, keys: { "1": generateVaultKey(), "2": k } })],
    ["clipsync.vaultKey", (k: string) => k],
  ] as const) {
    it(`is locked and wiped: ${name}`, async () => {
      const vaultKey = generateVaultKey();
      local.setItem(name, stored(vaultKey));
      const page = await tab();
      // React runs effects twice in development, so twice at once.
      const [ring] = await Promise.all([page.cachedRing(creds), page.cachedRing(creds)]);
      expect(await isSameVaultKey(currentKey(ring!), vaultKey)).toBe(true);
      expect(local.getItem(name)).toBeNull();
      expect(everythingStored(page.session)).not.toContain(vaultKey);
      expect(page.isPersisted()).toBe(true);
      expect(await entries()).toHaveLength(1);
    });
  }

  it("stays where it is if the browser can't store the locked one", async () => {
    const vaultKey = generateVaultKey();
    local.setItem("clipsync.vaultKey", vaultKey);
    vi.stubGlobal("indexedDB", { open: () => { throw new Error("no IndexedDB here"); } });
    const page = await tab();
    expect(await page.cachedRing(creds)).not.toBeNull();
    // It may be the only copy: a phone that joined by QR has no other.
    expect(local.getItem("clipsync.vaultKey")).toBe(vaultKey);
  });
});

describe("a browser without IndexedDB", () => {
  it("keeps the key for this page only, and never in the clear", async () => {
    vi.stubGlobal("indexedDB", { open: () => { throw new Error("no IndexedDB here"); } });
    const vaultKey = generateVaultKey();
    const page = await tab();
    await page.cacheEnrolmentKey(vaultKey, creds, true);
    expect(await page.cachedRing(creds)).not.toBeNull();
    expect(everythingStored(page.session)).not.toContain(vaultKey);
    page.forgetVaultKey();
    expect(await page.cachedRing(creds)).toBeNull();
  });
});

describe("keys left by a closed tab", () => {
  /** The service worker's copy of the same clean-up. */
  function serviceWorker(clients: { url: string }[]) {
    const on: Record<string, (e: unknown) => void> = {};
    const self = {
      addEventListener: (type: string, run: (e: unknown) => void) => (on[type] = run),
      location: { origin: "https://clip.test" },
      clients: { matchAll: async () => clients },
    };
    const code = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
    new Function("self", "indexedDB", "navigator", "setTimeout", code)(self, indexedDB, navigatorStub, (run: () => void) => setTimeout(run, 200));
    return async () => {
      let done: Promise<unknown> = Promise.resolve();
      on.message!({ data: { type: "clipsync:tab-closed" }, waitUntil: (p: Promise<unknown>) => (done = p) });
      await done;
    };
  }

  /** One open tab, one closed one, and one browser that keeps its key. */
  async function three() {
    const closed = await tab();
    await closed.cacheEnrolmentKey(generateVaultKey(), creds, false);
    closeTabs();
    const open = await tab();
    await open.cacheEnrolmentKey(generateVaultKey(), creds, false);
    const kept = await tab();
    await kept.cacheEnrolmentKey(generateVaultKey(), creds, true);
    expect(await entries()).toHaveLength(3);
    return { closed, open, kept };
  }

  for (const by of ["the next page to open", "the service worker"]) {
    it(`are deleted by ${by}, and no others`, async () => {
      const { closed, open, kept } = await three();
      if (by === "the service worker") await serviceWorker([])();
      else await (await tab()).sweepClosedTabs(5);
      expect(await entries()).toHaveLength(2);
      expect(await (await tab(closed.session)).cachedRing(creds).then((r) => r && r.current)).toBe(0); // the kept one
      vi.stubGlobal("sessionStorage", open.session);
      expect(await open.cachedRing(creds)).not.toBeNull();
      vi.stubGlobal("sessionStorage", kept.session);
      expect(await kept.cachedRing(creds)).not.toBeNull();
    });
  }

  it("are deleted even if the worker hears first, while the lock is still held", async () => {
    await (await tab()).cacheEnrolmentKey(generateVaultKey(), creds, false);
    const sweeping = serviceWorker([])();
    await new Promise((done) => setTimeout(done, 20));
    closeTabs();
    await sweeping;
    expect(await entries()).toEqual([]);
  });

  it("survive a reload, which looks like a close for a moment", async () => {
    const page = await tab();
    await page.cacheEnrolmentKey(generateVaultKey(), creds, false);
    closeTabs();
    const sweeping = serviceWorker([])();
    const reloaded = await tab(page.session);
    expect(await reloaded.cachedRing(creds)).not.toBeNull();
    await sweeping;
    expect(await entries()).toHaveLength(1);
  });

  it("wait while the docs are open, which may be that same tab", async () => {
    const page = await tab();
    await page.cacheEnrolmentKey(generateVaultKey(), creds, false);
    closeTabs();
    await serviceWorker([{ url: "https://clip.test/docs/agent" }])();
    expect(await entries()).toHaveLength(1);
  });
});

describe("a re-key, in a browser with several tabs", () => {
  /** A server that holds one sealed copy per re-key until it is told to delete them. */
  function server(first: string, deviceId = creds.deviceId) {
    let publicKey = "";
    let previous = first;
    let epoch = 0;
    let copies: { epoch: number; sealed: string }[] = [];
    const api = {
      setDeviceKey: async (body: { publicKey: string }) => {
        publicKey = body.publicKey;
        return { ok: true };
      },
      sealedVaultKey: async () => ({
        epoch,
        sealed: copies.find((c) => c.epoch === epoch)?.sealed ?? null,
        earlier: copies.filter((c) => c.epoch < epoch),
      }),
      forgetSealedKeys: async (through: number) => {
        copies = copies.filter((c) => c.epoch > through);
        return { ok: true };
      },
    } as unknown as ApiClient;
    const rekey = async () => {
      const vaultKey = generateVaultKey();
      epoch += 1;
      copies.push({ epoch, sealed: await sealVaultKeyForDevice({ deviceId, publicKey }, epoch, vaultKey, previous) });
      previous = vaultKey;
      return vaultKey;
    };
    return { api, rekey, copies: () => copies.length };
  }
  type Page = Awaited<ReturnType<typeof tab>>;
  /** Tabs share this process's globals, so one is brought to the front to act. */
  const inTab = <T>(page: Page, run: () => Promise<T>) => {
    vi.stubGlobal("sessionStorage", page.session);
    return run();
  };
  async function twoTabs() {
    const first = generateVaultKey();
    const { api, ...rest } = server(first);
    const a = await tab();
    const ringA = await a.cacheEnrolmentKey(first, creds, false);
    const b = await tab();
    const ringB = await b.cacheEnrolmentKey(first, creds, false);
    await inTab(a, () => a.syncRing(api, creds, ringA));
    return { api, ...rest, first, a, ringA, b, ringB };
  }

  it("leaves no copy on the server, and every tab with the new key", async () => {
    const { api, rekey, copies, a, ringA, b, ringB } = await twoTabs();
    const second = await rekey();
    const nextA = await inTab(a, () => a.syncRing(api, creds, ringA));
    expect(await isSameVaultKey(currentKey(nextA), second)).toBe(true);
    expect(copies()).toBe(0);
    // Asleep until now, with the old keys in memory.
    const nextB = await inTab(b, () => b.syncRing(api, creds, ringB));
    expect(nextB.current).toBe(1);
    expect(await isSameVaultKey(currentKey(nextB), second)).toBe(true);
  });

  it("lets a tab that slept through two of them take the second itself", async () => {
    const { api, rekey, a, ringA, b, ringB } = await twoTabs();
    await rekey();
    const nextA = await inTab(a, () => a.syncRing(api, creds, ringA));
    await rekey();
    await inTab(a, () => a.syncRing(api, creds, nextA));
    const nextB = await inTab(b, () => b.syncRing(api, creds, ringB));
    expect(Object.keys(nextB.keys)).toEqual(["0", "1", "2"]);
  });

  it("gives nothing to a tab that was another device", async () => {
    const { api, rekey, a, ringA } = await twoTabs();
    const other = { ...creds, deviceId: "dev_old" };
    const old = await tab();
    const oldRing = await old.cacheEnrolmentKey(generateVaultKey(), other, false);
    await rekey();
    await inTab(a, () => a.syncRing(api, creds, ringA));
    expect((await inTab(old, () => old.cachedRing(other)))!.current).toBe(oldRing.current);
  });

  it("keeps the copy while this tab's keys are not in the store", async () => {
    const { api, rekey, copies, a, ringA } = await twoTabs();
    await rekey();
    const real = indexedDB;
    vi.stubGlobal("indexedDB", {
      open: (name: string, version: number) => {
        if (name === "clipsync-vault") throw new Error("the store is broken");
        return real.open(name, version);
      },
    });
    expect((await inTab(a, () => a.syncRing(api, creds, ringA))).current).toBe(1);
    expect(copies()).toBe(1);
  });

  it("that left this browser out still says so", async () => {
    const { api, rekey, a, ringA } = await twoTabs();
    await rekey();
    await api.forgetSealedKeys(1);
    await expect(inTab(a, () => a.syncRing(api, creds, ringA))).rejects.toThrow(/without a copy for this device/);
  });
});

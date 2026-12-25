/**
 * Minimal service worker.
 *
 * Exists because Android requires a registered worker with a fetch handler
 * before it will treat the site as installable, and installation is what puts
 * ClipSync in the system share sheet. It also receives what is shared, so
 * that nothing shared ever reaches the network before it is encrypted.
 *
 * And it deletes the vault keys of tabs that have closed, which can't do that
 * themselves (src/vaultStore.ts).
 *
 * It deliberately does not cache. Clipboard history is ciphertext fetched with
 * a bearer token; putting any of it in a cache would outlive the tab that
 * holds the key, for no benefit.
 */

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname !== "/share") return;

  // The share sheet (manifest.webmanifest) POSTs what was shared, files and
  // all, as a form. Passed through, that form -- the plaintext -- would
  // travel to the edge. So it is answered here and never forwarded: the
  // share is kept in IndexedDB and the page is sent to pick it up, encrypt
  // it and upload it (decisions §35).
  if (event.request.method === "POST") {
    event.respondWith(stashShare(event.request));
    return;
  }

  // Older installs, whose manifest still says GET, open /share?text=<text>.
  // Answer that navigation with the app shell fetched *without* the query:
  // the page still reads the text from its own location, and the text never
  // leaves the phone.
  if (event.request.mode === "navigate") {
    event.respondWith(fetch("/", { credentials: "same-origin" }));
  }
  // Everything else passes through to the network.
});

/*
 * Shares waiting for the page. The page reads and deletes them through
 * src/shares.ts, which must name the same database and store.
 */
const SHARE_DB = "clipsync-shares";
const SHARE_STORE = "shares";

function openShares() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(SHARE_STORE, { autoIncrement: true });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function stashShare(request) {
  const back = (query) => Response.redirect(new URL(`/share?${query}`, self.location.origin).href, 303);
  try {
    const form = await request.formData();
    const field = (name) => {
      const value = form.get(name);
      return typeof value === "string" ? value : "";
    };
    const share = {
      title: field("title"),
      text: field("text"),
      url: field("url"),
      files: form.getAll("files").filter((f) => typeof f !== "string" && f.size > 0),
      at: Date.now(),
    };
    const db = await openShares();
    try {
      const id = await new Promise((resolve, reject) => {
        const req = db.transaction(SHARE_STORE, "readwrite").objectStore(SHARE_STORE).add(share);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return back(`pending=${id}`);
    } finally {
      db.close();
    }
  } catch {
    // Still never forwarded: the page says it could not be received.
    return back("failed");
  }
}

/*
 * A closed tab's vault keys (decisions §20). The page says when it goes, and
 * says the same when it reloads, so its entry is deleted only if nobody holds
 * its lock both now and in a while. src/vaultStore.ts names the same database,
 * store and locks, and does this too when a page opens.
 */
const VAULT_DB = "clipsync-vault";
const VAULT_STORE = "rings";

self.addEventListener("message", (event) => {
  if (event.data?.type === "clipsync:tab-closed") event.waitUntil(sweepClosedTabs().catch(() => undefined));
});

async function sweepClosedTabs() {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  // The page says it is going while it still holds its lock.
  await wait(2_000);
  const before = await abandonedRings();
  if (before.length === 0) return;
  await wait(8_000);
  // Reading the docs in that same tab: it may come back.
  const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  if (pages.some((page) => new URL(page.url).pathname.startsWith("/docs"))) return;
  for (const id of await abandonedRings()) {
    if (before.includes(id)) await withRings("readwrite", (rings) => rings.delete(id));
  }
}

async function abandonedRings() {
  const { held } = await navigator.locks.query();
  const names = new Set(held.map((lock) => lock.name));
  const ids = await withRings("readonly", (rings) => rings.getAllKeys());
  const entries = await withRings("readonly", (rings) => rings.getAll());
  return ids.filter((id, i) => !entries[i]?.kept && !names.has(`clipsync-vault:${id}`));
}

async function withRings(mode, run) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open(VAULT_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(VAULT_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const req = run(db.transaction(VAULT_STORE, mode).objectStore(VAULT_STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

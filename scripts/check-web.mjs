/**
 * Is a live site serving exactly the web app that this source builds?
 *
 *   npm ci && npm run build -w @clipsync/web
 *   node scripts/check-web.mjs https://clip.rfh.et [checkout]
 *
 * Compares every built file, both installers, and the security policy each
 * page comes with. The web app holds the vault keys, and the server that
 * serves it is trusted with nothing else, so a change to it matters. The build
 * gives the same bytes every time, so anyone can run this against the commit
 * that is live; .github/workflows/web-check.yml does, on a schedule.
 *
 * It sees what this machine is served: a server that singles somebody out can
 * still hide it (decisions §69).
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const origin = new URL(process.argv[2] ?? "https://clip.rfh.et").origin;
const root = process.argv[3] ?? ".";
const dist = join(root, "apps", "web", "dist");
const read = (...path) => readFileSync(join(root, ...path), "utf8");

const policy = /^\s+Content-Security-Policy:\s*(.+?)\s*$/m.exec(readFileSync(join(dist, "_headers"), "utf8"))[1];
const releasesRepo = /"RELEASES_REPO":\s*"([^"]+)"/.exec(read("apps", "worker", "wrangler.jsonc"))[1];

/** The address a built file is served at: pages lose their .html. */
const addressOf = (file) => `/${file.replace(/(^|\/)index\.html$/, "$1").replace(/\.html$/, "")}`;

/** What each address should answer. */
const expected = new Map();
for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || entry.name === "_headers") continue;
  const path = join(entry.parentPath, entry.name);
  const file = path.slice(dist.length + 1).replaceAll("\\", "/");
  expected.set(addressOf(file), { body: readFileSync(path), page: file.endsWith(".html") });
}
for (const name of ["install.sh", "install.ps1"]) {
  const body = read("scripts", name).replaceAll("__CLIPSYNC_URL__", origin).replaceAll("__CLIPSYNC_REPO__", releasesRepo);
  expected.set(`/${name}`, { body: Buffer.from(body), page: false });
}
// Any address the app handles itself gets its page too.
expected.set("/settings/security", expected.get("/"));

/**
 * What Cloudflare's bot protection puts at the end of every page. An inline
 * script, which our policy keeps from running, so it is let through only
 * under exactly that policy.
 */
const CLOUDFLARE = /<script>[^<]*window\.__CF\$cv\$params[^<]*<\/script>(?=<\/body>)/;

let cloudflare = false;

async function problemWith(address, { body, page }) {
  const res = await fetch(origin + address, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (res.headers.get("cf-mitigated") === "challenge") return "could not be read: Cloudflare's bot protection turned this machine away";
  if (res.status !== 200) return `answered ${res.status}`;
  let got = Buffer.from(await res.arrayBuffer());
  if (page) {
    if (res.headers.get("content-security-policy") !== policy) return "has a different Content-Security-Policy";
    const without = got.toString("utf8").replace(CLOUDFLARE, "");
    if (without.length !== got.toString("utf8").length) {
      cloudflare = true;
      got = Buffer.from(without);
    }
  }
  return got.equals(body) ? null : "is not what was built";
}

const problems = [];
const queue = [...expected];
await Promise.all(
  Array.from({ length: 6 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [address, want] = next;
      const problem = await problemWith(address, want).catch((err) => `could not be read: ${err.cause?.message ?? err.message}`);
      if (problem) problems.push(`${address} ${problem}`);
    }
  }),
);

if (cloudflare) console.log("Cloudflare added a script to the pages. The security policy keeps it from running.");
if (problems.length) {
  console.error(`${origin} does not match this build:\n${problems.sort().map((p) => `  ${p}`).join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`${origin} serves exactly this build: ${expected.size} addresses checked.`);
}

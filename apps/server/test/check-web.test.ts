/** scripts/check-web.mjs: is a live site serving exactly the web app that was built? */

import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const repo = join(import.meta.dirname, "..", "..", "..");
const CSP = "default-src 'self'; script-src 'self'";
const PAGE = '<html><head><script src="/assets/app.js"></script></head><body></body></html>';

/** A checkout holding a small build. */
function checkout(): string {
  const dir = mkdtempSync(join(tmpdir(), "clipsync-check-"));
  const dist = join(dir, "apps", "web", "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  mkdirSync(join(dist, "docs"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "apps", "worker"));
  writeFileSync(join(dist, "index.html"), PAGE);
  writeFileSync(join(dist, "docs", "index.html"), "<body>docs</body>");
  writeFileSync(join(dist, "docs", "agent.html"), "<body>agent</body>");
  writeFileSync(join(dist, "assets", "app.js"), "run()");
  writeFileSync(join(dist, "_headers"), `# why\n/*\n  Content-Security-Policy: ${CSP}\n  X-Frame-Options: DENY\n`);
  for (const f of ["install.sh", "install.ps1"]) writeFileSync(join(dir, "scripts", f), "get __CLIPSYNC_URL__ __CLIPSYNC_REPO__\n");
  cpSync(join(repo, "apps", "worker", "wrangler.jsonc"), join(dir, "apps", "worker", "wrangler.jsonc"));
  return dir;
}

type Answer = { status?: number; body: string; headers?: Record<string, string> };
let server: Server | undefined;
afterEach(() => server?.close());

/** Serve that build as it should be, except where `change` says otherwise, and check it. */
async function check(change: (path: string, honest: Answer) => Answer = (_, a) => a) {
  let origin = "";
  const files: Record<string, string> = {
    "/": PAGE,
    "/docs/": "<body>docs</body>",
    "/docs/agent": "<body>agent</body>",
    "/assets/app.js": "run()",
  };
  server = createServer((req, res) => {
    const path = req.url!;
    const body = /^\/install\./.test(path) ? `get ${origin} robavelii/clipboard-worker\n` : (files[path] ?? PAGE);
    const a = change(path, { body, headers: { "content-security-policy": CSP } });
    res.writeHead(a.status ?? 200, a.headers).end(a.body);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const child = spawn(process.execPath, [join(repo, "scripts", "check-web.mjs"), origin, checkout()]);
  let out = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (out += d));
  const code = await new Promise<number | null>((r) => child.on("close", r));
  return { code, out };
}

const only = (at: string, to: Partial<Answer>) => (path: string, a: Answer) => (path === at ? { ...a, ...to } : a);

it("passes a site that serves what was built", async () => {
  expect(await check()).toMatchObject({ code: 0 });
});

it.each([
  ["a script", "/assets/app.js", "run();steal()"],
  ["the page", "/", PAGE.replace("app.js", "other.js")],
  ["a page inside", "/docs/agent", "<body>other</body>"],
  ["an installer", "/install.sh", "get https://elsewhere.example robavelii/clipboard-worker\n"],
])("names %s that was changed", async (_, path, body) => {
  const { code, out } = await check(only(path, { body }));
  expect(code).toBe(1);
  expect(out).toContain(`${path} is not what was built`);
});

it("notices a weaker security policy", async () => {
  const headers = { "content-security-policy": `${CSP} 'unsafe-inline'` };
  const { code, out } = await check(only("/", { headers }));
  expect(code).toBe(1);
  expect(out).toContain("/ has a different Content-Security-Policy");
});

it("allows the script Cloudflare adds, only while the policy stops it running", async () => {
  const body = PAGE.replace("</body>", "<script>(function(){window.__CF$cv$params={r:'1'}})();</script></body>");
  const added = await check(only("/", { body }));
  expect(added).toMatchObject({ code: 0 });
  expect(added.out).toContain("Cloudflare added a script");
  server!.close();
  expect((await check(only("/", { body, headers: {} }))).code).toBe(1);
});

it("does not pass a site it was kept from reading", async () => {
  const { code, out } = await check(() => ({ status: 403, body: "no", headers: { "cf-mitigated": "challenge" } }));
  expect(code).toBe(1);
  expect(out).toContain("bot protection");
});

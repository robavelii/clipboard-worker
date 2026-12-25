/** The at-rest key on this server (decisions §64): from the start, and with nothing left behind in the file. */

import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startServer } from "../src/server";

const ADMIN = "test-admin-secret";
const random = () => randomBytes(32).toString("base64url");

const start = (dataDir: string, atRestKey?: string) =>
  startServer({ dataDir, port: 0, adminSecret: ADMIN, atRestKey, log: () => {} });

const json = async (url: string, init: { method: string; token?: string; body?: unknown }) => {
  const res = await fetch(url, {
    method: init.method,
    headers: { "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
};

describe("the at-rest key", () => {
  it("protects what was stored without it at the next start, and leaves no copy in the file", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "clipsync-rest-"));
    const wrapped = `k1.${random()}.${random()}`;
    // Long, so that what replaces it can't cover all of it.
    const earlier = Array.from({ length: 10 }, random);
    const [proof, authHash] = [random(), random()];
    const earlierHash = createHash("sha256").update(proof).digest("base64url");

    let server = await start(dataDir);
    const { body: device } = await json(`${server.url}/api/auth/bootstrap`, {
      method: "POST",
      body: { adminSecret: ADMIN, deviceName: "test", platform: "linux" },
    });
    const put = (body: object) => json(`${server.url}/api/vault/key`, { method: "PUT", token: device.token, body });
    expect((await put({ wrappedVaultKey: `k1.${earlier.join("")}`, authHash: earlierHash })).status).toBe(200);
    // A new passphrase leaves parts of the last one's key in the file.
    expect((await put({ wrappedVaultKey: wrapped, authHash, authProof: proof })).status).toBe(200);
    await server.close();
    const file = () => readFileSync(join(dataDir, "clipsync.db")).toString("latin1");
    expect(file()).toContain(wrapped);

    server = await start(dataDir, random());
    const read = await json(`${server.url}/api/vault/key`, { method: "GET", token: device.token });
    await server.close();
    expect(read.body.wrappedVaultKey).toBe(wrapped);
    for (const gone of [...earlier, earlierHash, wrapped, authHash]) expect(file()).not.toContain(gone);
  });

  it("stops the server from starting when it is too short", async () => {
    await expect(start(mkdtempSync(join(tmpdir(), "clipsync-rest-")), "short")).rejects.toThrow(/32/);
  });
});

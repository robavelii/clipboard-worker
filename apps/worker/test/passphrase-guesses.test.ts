/** Checking a passphrase from a signed-in device is limited too (decisions §62). */

import { beforeEach, describe, expect, it } from "vitest";
import type { Credentials } from "@clipsync/protocol";
import { api, bootstrap, freshAddress, roomInTheMinute } from "./helpers";

beforeEach(() => roomInTheMinute());

/** Every signed-in request that says whether a passphrase is right. */
const CHECKS: [method: string, path: string][] = [
  ["DELETE", "/api/account"],
  ["PUT", "/api/account/email"],
  ["PUT", "/api/account/recovery"],
  ["DELETE", "/api/account/recovery"],
  ["PUT", "/api/vault/key"],
  ["POST", "/api/vault/auth"],
  ["POST", "/api/vault/rotate"],
  ["DELETE", "/api/devices/dev_other"],
];

const guess = async (who: Credentials, [method, path]: [string, string], ip?: string) =>
  (await api(path, { method, token: who.token, ip, body: { authProof: "a guess" } })).status;

describe("guessing the passphrase with a device's token", () => {
  it.each(CHECKS)("%s %s stops after ten a minute", async (method, path) => {
    const owner = await bootstrap("owner");
    const ip = freshAddress();
    for (let i = 0; i < 10; i++) {
      const status = await guess(owner, [method, path], ip);
      expect([400, 403, 404]).toContain(status);
    }
    // The limiter counts by the clock's minute, so a new one may just have begun.
    let more = 0;
    while (more < 11 && (await guess(owner, [method, path], ip)) !== 429) more++;
    expect(more).toBeLessThan(11);
  });

  // Retried, since a new minute halfway through starts the budget over.
  it("shares one budget between them, kept apart for each address", { retry: 2 }, async () => {
    const owner = await bootstrap("owner");
    const ip = freshAddress();
    for (let i = 0; i < 10; i++) expect(await guess(owner, CHECKS[i % CHECKS.length]!, ip)).not.toBe(429);
    for (const check of CHECKS) expect(await guess(owner, check, ip)).toBe(429);

    expect(await guess(owner, CHECKS[0]!, freshAddress())).not.toBe(429);
    // Reading the account, and local development, are left alone.
    expect((await api("/api/auth/me", { token: owner.token, ip })).status).toBe(200);
    expect(await guess(owner, CHECKS[0]!)).not.toBe(429);
  });
});

/** A browser's sealed copies go once it has stored the keys in them (decisions §20). */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { generateDeviceKeypair } from "@clipsync/crypto";
import { ApiClient } from "@clipsync/client";
import { refreshVaultRing, registerDeviceKey, rekeyVault } from "@clipsync/client/rekey";
import { ringOf } from "@clipsync/client/ring";
import { unlockVault } from "@clipsync/client/vault";
import type { Credentials } from "@clipsync/protocol";
import { bootstrap } from "./helpers";

const clientFor = (creds: Credentials) =>
  new ApiClient("https://clip.test", creds.token, ((input: RequestInfo, init?: RequestInit) => SELF.fetch(input, init)) as typeof fetch);

/** An account re-keyed `times` times, and a browser and a laptop that have collected nothing. */
async function rekeyed(times: number) {
  const owner = await bootstrap("owner");
  const pass = `collected test ${crypto.randomUUID()}`;
  const { vaultKey } = await unlockVault(clientFor(owner), pass, owner, true);
  const first = ringOf(vaultKey, 0);
  const join = async (name: string) => {
    const creds = await bootstrap(name);
    const keypair = await generateDeviceKeypair(false);
    await registerDeviceKey(clientFor(creds), keypair.publicKey, { account: creds.userId, deviceId: creds.deviceId, ring: first });
    const api = clientFor(creds);
    const copies = async () => {
      const { sealed, earlier = [] } = await api.sealedVaultKey();
      return earlier.length + (sealed ? 1 : 0);
    };
    const refresh = (store?: () => Promise<boolean>, ring = first) =>
      refreshVaultRing(api, keypair, creds.deviceId, ring, creds.userId, (key) => key, store);
    return { api, copies, refresh };
  };
  const browser = await join("browser");
  const laptop = await join("laptop");
  let ring = first;
  for (let i = 0; i < times; i++) {
    const client = clientFor(owner);
    ({ ring } = await rekeyVault(client, { account: owner.userId, kdfSalt: owner.kdfSalt, ring }, pass, await client.devices()));
  }
  return { browser, laptop, ring };
}

describe("a sealed copy that has been collected", () => {
  it("is deleted once the keys are stored, for that device only", async () => {
    const { browser, laptop, ring } = await rekeyed(2);
    expect(await browser.copies()).toBe(2);
    let whileStoring = 0;
    const next = await browser.refresh(async () => {
      whileStoring = await browser.copies();
      return true;
    });
    expect(next.keys["2"]).toBe(ring.keys["2"]);
    expect(whileStoring).toBe(2);
    expect(await browser.copies()).toBe(0);
    expect(await laptop.copies()).toBe(2);
  });

  it("stays if the keys could not be stored, or the device keeps none", async () => {
    const { browser } = await rekeyed(1);
    await browser.refresh(async () => false);
    await browser.refresh();
    expect(await browser.copies()).toBe(1);
  });

  it("goes too when the device already had the key, as the one that re-keyed does", async () => {
    const { browser, ring } = await rekeyed(1);
    expect(await browser.refresh(async () => true, ring)).toBe(ring);
    expect(await browser.copies()).toBe(0);
  });

  it("is not asked about when there is none", async () => {
    const { browser, ring } = await rekeyed(1);
    await browser.refresh(async () => true, ring);
    await browser.refresh(() => Promise.reject(new Error("nothing to store for")), ring);
  });
});

it("a copy newer than what was collected stays", async () => {
  const { browser } = await rekeyed(2);
  await browser.api.forgetSealedKeys(1);
  const { epoch, sealed, earlier } = await browser.api.sealedVaultKey();
  expect({ epoch, sealed: Boolean(sealed), earlier }).toEqual({ epoch: 2, sealed: true, earlier: [] });
});

it("needs to be told how far", async () => {
  const creds = await bootstrap("browser");
  for (const query of ["", "?through=", "?through=-1", "?through=1.5", "?through=all"]) {
    const res = await SELF.fetch(`https://clip.test/api/vault/sealed${query}`, { method: "DELETE", headers: { authorization: `Bearer ${creds.token}` } });
    expect(res.status, query).toBe(400);
  }
  expect((await SELF.fetch("https://clip.test/api/vault/sealed?through=1", { method: "DELETE" })).status).toBe(401);
});

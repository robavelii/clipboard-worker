/** Wrapped keys name their account and epoch (decisions §59), and those from before move to that. */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { authHashOf, generateVaultKey, fromBase64Url, openVault, toBase64Url } from "@clipsync/crypto";
import { ApiClient } from "@clipsync/client";
import { rekeyVault } from "@clipsync/client/rekey";
import { currentKey, ringOf } from "@clipsync/client/ring";
import { changePassphrase, unlockVault } from "@clipsync/client/vault";
import { bootstrap } from "./helpers";

const newPass = () => `bound test ${crypto.randomUUID()}`;

/** The older form, which names neither. */
async function wrapUnbound(kek: CryptoKey, vaultKey: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, kek, fromBase64Url(vaultKey));
  return `k1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
}

/** An account whose key an earlier release wrapped, or, `fresh`, this one. */
async function account(fresh = false) {
  const owner = await bootstrap("owner");
  const client = new ApiClient("https://clip.test", owner.token, ((input: RequestInfo, init?: RequestInit) => SELF.fetch(input, init)) as typeof fetch);
  const pass = newPass();
  let vaultKey = generateVaultKey();
  if (fresh) {
    ({ vaultKey } = await unlockVault(client, pass, owner, true));
  } else {
    const opened = await openVault(pass, owner.kdfSalt);
    await client.putVaultKey({
      wrappedVaultKey: await wrapUnbound(opened.kek, vaultKey),
      authHash: await authHashOf(opened.authProof),
    });
  }
  const stored = async () => ({ userId: owner.userId, ...(await client.vaultKey()) });
  return { owner, client, pass, vaultKey, stored };
}

describe("a bound wrapped key", () => {
  it("is what a new account gets, and unlocks it", async () => {
    const { client, pass, vaultKey, stored } = await account(true);
    expect((await stored()).wrappedVaultKey).toMatch(/^k2\./);
    expect((await unlockVault(client, pass, await stored())).vaultKey).toBe(vaultKey);
  });

  it("does not unlock as a later epoch's", async () => {
    const { client, pass, stored } = await account(true);
    await expect(unlockVault(client, pass, { ...(await stored()), keyEpoch: 1 })).rejects.toThrow();
  });

  it("replaces the older form at a passphrase change", async () => {
    const { owner, client, pass, vaultKey, stored } = await account();
    expect((await stored()).wrappedVaultKey).toMatch(/^k1\./);
    expect((await unlockVault(client, pass, await stored())).vaultKey).toBe(vaultKey);
    const next = newPass();
    await changePassphrase(client, { account: owner.userId, kdfSalt: owner.kdfSalt, ring: ringOf(vaultKey, 0) }, pass, next);
    expect((await stored()).wrappedVaultKey).toMatch(/^k2\./);
    expect((await unlockVault(client, next, await stored())).vaultKey).toBe(vaultKey);

  });

  it("replaces the older form at a re-key", async () => {
    const { owner, client, pass, vaultKey, stored } = await account();
    const done = await rekeyVault(
      client,
      { account: owner.userId, kdfSalt: owner.kdfSalt, ring: ringOf(vaultKey, 0) },
      pass,
      await client.devices(),
    );
    expect((await stored()).wrappedVaultKey).toMatch(/^k2\./);
    expect((await unlockVault(client, pass, await stored())).vaultKey).toBe(currentKey(done.ring));
  });

  it("is not made from a key other than the one this device holds", async () => {
    // The older form can't say which epoch it is of, so an outdated one opens.
    const { owner, client, pass, stored } = await account();
    const before = await stored();
    const held = ringOf(generateVaultKey(), 0);
    await expect(
      changePassphrase(client, { account: owner.userId, kdfSalt: owner.kdfSalt, ring: held }, pass, newPass()),
    ).rejects.toThrow(/different vault key/);
    expect(await stored()).toEqual(before);
  });
});

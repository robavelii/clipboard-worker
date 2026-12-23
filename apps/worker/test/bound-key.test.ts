/** Wrapped keys bound to an account and epoch (decisions §59): taken, kept and opened. */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { authHashOf, generateVaultKey, openVault, wrapBoundVaultKey } from "@clipsync/crypto";
import { ApiClient } from "@clipsync/client";
import { rekeyVault } from "@clipsync/client/rekey";
import { currentKey, ringOf } from "@clipsync/client/ring";
import { changePassphrase, unlockVault } from "@clipsync/client/vault";
import { bootstrap } from "./helpers";

const newPass = () => `bound test ${crypto.randomUUID()}`;

/** An account whose key a later release wrapped. */
async function bound() {
  const owner = await bootstrap("owner");
  const client = new ApiClient("https://clip.test", owner.token, ((input: RequestInfo, init?: RequestInit) => SELF.fetch(input, init)) as typeof fetch);
  const pass = newPass();
  const opened = await openVault(pass, owner.kdfSalt);
  const vaultKey = generateVaultKey();
  await client.putVaultKey({
    wrappedVaultKey: await wrapBoundVaultKey(opened.kek, vaultKey, { account: owner.userId, epoch: 0 }),
    authHash: await authHashOf(opened.authProof),
  });
  const stored = async () => ({ userId: owner.userId, ...(await client.vaultKey()) });
  return { owner, client, pass, vaultKey, stored };
}

describe("a bound wrapped key", () => {
  it("unlocks the account it is for", async () => {
    const { client, pass, vaultKey, stored } = await bound();
    expect((await stored()).wrappedVaultKey).toMatch(/^k2\./);
    expect((await unlockVault(client, pass, await stored())).vaultKey).toBe(vaultKey);
  });

  it("does not unlock as a later epoch's", async () => {
    const { client, pass, stored } = await bound();
    await expect(unlockVault(client, pass, { ...(await stored()), keyEpoch: 1 })).rejects.toThrow();
  });

  it("goes through a passphrase change and a re-key", async () => {
    const { owner, client, pass, vaultKey, stored } = await bound();
    const next = newPass();
    await changePassphrase(client, { account: owner.userId, kdfSalt: owner.kdfSalt }, pass, next);
    expect((await unlockVault(client, next, await stored())).vaultKey).toBe(vaultKey);

    const done = await rekeyVault(
      client,
      { account: owner.userId, kdfSalt: owner.kdfSalt, ring: ringOf(vaultKey, 0) },
      next,
      await client.devices(),
    );
    expect((await unlockVault(client, next, await stored())).vaultKey).toBe(currentKey(done.ring));
  });
});

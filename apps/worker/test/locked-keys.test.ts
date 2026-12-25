/** A browser that holds only a locked vault key does all it did with the raw one (decisions §20). */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DecryptError,
  generateDeviceKeypair,
  generateVaultKey,
  isSameVaultKey,
  lockVaultKey,
  type LockedVaultKey,
} from "@clipsync/crypto";
import { ApiClient } from "@clipsync/client";
import { refreshVaultRing, registerDeviceKey, rekeyVault } from "@clipsync/client/rekey";
import { setUpRecovery } from "@clipsync/client/recovery";
import { currentKey, readClip, ringKeysFrom, ringOf, sealText } from "@clipsync/client/ring";
import { unlockVault, vaultKeyWithPassphrase } from "@clipsync/client/vault";
import type { Credentials } from "@clipsync/protocol";
import { bootstrap } from "./helpers";

const clientFor = (creds: Credentials) =>
  new ApiClient("https://clip.test", creds.token, ((input: RequestInfo, init?: RequestInit) => SELF.fetch(input, init)) as typeof fetch);

async function account() {
  const owner = await bootstrap("owner");
  const pass = `locked test ${crypto.randomUUID()}`;
  const client = clientFor(owner);
  const { vaultKey } = await unlockVault(client, pass, owner, true);
  const keep = (key: string) => lockVaultKey(key, owner.kdfSalt);
  const ring = ringOf(await keep(vaultKey), 0);
  return { owner, pass, client, vaultKey, keep, ring };
}

const isLocked = (key: LockedVaultKey) => Object.values(key).every((k) => k instanceof CryptoKey && !k.extractable);

describe("with only a locked key", () => {
  it("clips are written and read", async () => {
    const { owner, client, vaultKey, ring } = await account();
    const keys = await ringKeysFrom(ring, owner.kdfSalt);
    await client.createClip(await sealText(keys, owner.userId, owner.deviceId, "from a browser"));
    const { clips } = await client.listClips(5);
    const raw = await ringKeysFrom(ringOf(vaultKey, 0), owner.kdfSalt);
    expect((await readClip(raw, clips[0]!, owner.userId)).text).toBe("from a browser");
    expect((await readClip(keys, clips[0]!, owner.userId)).text).toBe("from a browser");
  });

  it("the passphrase gives the vault key back, checked against the one held", async () => {
    const { owner, pass, client, vaultKey, ring } = await account();
    const context = { account: owner.userId, kdfSalt: owner.kdfSalt, ring };
    expect(await vaultKeyWithPassphrase(client, context, pass)).toBe(vaultKey);
    await expect(vaultKeyWithPassphrase(client, context, "not it")).rejects.toBeInstanceOf(DecryptError);
    const stranger = ringOf(await lockVaultKey(generateVaultKey(), owner.kdfSalt), 0);
    await expect(vaultKeyWithPassphrase(client, { ...context, ring: stranger }, pass)).rejects.toThrow(/different vault key/);
    const behind = ringOf(currentKey(ring), 4);
    await expect(vaultKeyWithPassphrase(client, { ...context, ring: behind }, pass)).rejects.toThrow(/missed a re-key/);
  });

  it("a re-key runs, and its new key is locked before anyone sees it", async () => {
    const { owner, pass, client, keep, ring } = await account();
    const keys = await ringKeysFrom(ring, owner.kdfSalt);
    await client.createClip(await sealText(keys, owner.userId, owner.deviceId, "moved"));
    const seen: LockedVaultKey[] = [];
    const done = await rekeyVault(client, { account: owner.userId, kdfSalt: owner.kdfSalt, ring }, pass, {
      ...(await client.devices()),
      keep,
      onRotated: (next) => void seen.push(currentKey(next)),
    });
    expect(done).toMatchObject({ reencrypted: 1, unreadable: 0, epoch: 1 });
    expect(seen).toHaveLength(1);
    expect(Object.values(done.ring.keys).every(isLocked)).toBe(true);
    const { vaultKey } = await unlockVault(client, pass, { ...owner, ...(await client.vaultKey()) });
    expect(await isSameVaultKey(currentKey(done.ring), vaultKey)).toBe(true);
  });

  it("another device's re-key is picked up, and locked", async () => {
    const { owner, pass, client, vaultKey, keep, ring } = await account();
    const phone = await bootstrap("phone");
    const keypair = await generateDeviceKeypair(false);
    const holder = { account: phone.userId, deviceId: phone.deviceId, ring };
    expect(await registerDeviceKey(clientFor(phone), keypair.publicKey, holder)).toBe(true);
    const raw = ringOf(vaultKey, 0);
    const done = await rekeyVault(client, { account: owner.userId, kdfSalt: owner.kdfSalt, ring: raw }, pass, await client.devices());
    const next = await refreshVaultRing(clientFor(phone), keypair, phone.deviceId, ring, phone.userId, keep);
    expect(next.current).toBe(1);
    expect(isLocked(currentKey(next))).toBe(true);
    expect(await isSameVaultKey(currentKey(next), currentKey(done.ring))).toBe(true);
  });

  it("a recovery key is made", async () => {
    const { owner, pass, client, ring } = await account();
    const opts = { account: owner.userId, kdfSalt: owner.kdfSalt, vaultKey: currentKey(ring) };
    await expect(setUpRecovery(client, { ...opts, passphrase: "not it" })).rejects.toBeInstanceOf(DecryptError);
    expect(await setUpRecovery(client, { ...opts, passphrase: pass })).toMatch(/^CSR1-/);
    expect((await client.recoveryStatus()).epoch).toBe(0);
  });
});

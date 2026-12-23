/** Re-keys sealed from the key they replace, and a device that missed some (decisions §60). */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { authHashOf, generateDeviceKeypair, generateVaultKey, openVault, sealVaultKeyForDevice, wrapVaultKey } from "@clipsync/crypto";
import { ApiClient } from "@clipsync/client";
import { NoSealedKeyError, refreshVaultRing, registerDeviceKey } from "@clipsync/client/rekey";
import { ringOf } from "@clipsync/client/ring";
import { unlockVault } from "@clipsync/client/vault";
import type { Credentials } from "@clipsync/protocol";
import { bootstrap } from "./helpers";

const clientFor = (creds: Credentials) =>
  new ApiClient("https://clip.test", creds.token, ((input: RequestInfo, init?: RequestInit) => SELF.fetch(input, init)) as typeof fetch);

/** An account with a phone that is offline, and re-keys as a later release will make them. */
async function account() {
  const owner = await bootstrap("owner");
  const phone = await bootstrap("phone");
  const client = clientFor(owner);
  const pass = `chain test ${crypto.randomUUID()}`;
  const first = (await unlockVault(client, pass, owner, true)).vaultKey;
  const opened = await openVault(pass, owner.kdfSalt);
  const authHash = await authHashOf(opened.authProof);
  const keypair = await generateDeviceKeypair(false);
  const ring = ringOf(first, 0);
  await registerDeviceKey(clientFor(phone), keypair.publicKey, { account: phone.userId, deviceId: phone.deviceId, ring });

  const keys = [first];
  /** `from` is the key the phone's copy is sealed from; null for the older form. */
  const rekey = async (from: string | null = keys.at(-1)!) => {
    const next = generateVaultKey();
    const epoch = keys.length;
    await client.rotateVault({
      fromEpoch: epoch - 1,
      authProof: opened.authProof,
      authHash,
      wrappedVaultKey: await wrapVaultKey(opened.kek, next),
      sealedKeys: [
        {
          deviceId: phone.deviceId,
          sealed: await sealVaultKeyForDevice({ deviceId: phone.deviceId, publicKey: keypair.publicKey }, epoch, next, from ?? undefined),
        },
      ],
    });
    keys.push(next);
  };
  const refresh = () => refreshVaultRing(clientFor(phone), keypair, phone.deviceId, ring, phone.userId);
  return { phone, keys, rekey, refresh };
}

describe("a device that was offline for a re-key", () => {
  it("follows each one it missed, from the key it holds", async () => {
    const { keys, rekey, refresh } = await account();
    for (let i = 0; i < 3; i++) await rekey();
    expect(await refresh()).toEqual({ current: 3, keys: { 0: keys[0], 1: keys[1], 2: keys[2], 3: keys[3] } });
  });

  it("follows a run that an older client had a part in", async () => {
    const { keys, rekey, refresh } = await account();
    await rekey();
    await rekey(null);
    await rekey();
    expect((await refresh()).keys["3"]).toBe(keys[3]);
  });

  it("does not take a key that was not sealed from the one before it", async () => {
    const { rekey, refresh } = await account();
    await rekey();
    await rekey(generateVaultKey());
    await expect(refresh()).rejects.toBeInstanceOf(NoSealedKeyError);
  });
});

it("keeps the last sixteen copies for each device", async () => {
  const { phone, rekey } = await account();
  for (let i = 0; i < 18; i++) await rekey();
  const { epoch, earlier } = await clientFor(phone).sealedVaultKey();
  expect(epoch).toBe(18);
  expect(earlier?.map((copy) => copy.epoch)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
});

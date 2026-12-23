/**
 * A re-key goes to the devices a person was shown, and no others (decisions §58).
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { generateDeviceKeypair } from "@clipsync/crypto";
import { ApiClient } from "@clipsync/client";
import { registerDeviceKey, rekeyRecipients, rekeyVault } from "@clipsync/client/rekey";
import { ringOf } from "@clipsync/client/ring";
import { revokeWithPassphrase } from "@clipsync/client/account";
import { unlockVault } from "@clipsync/client/vault";
import type { Credentials } from "@clipsync/protocol";
import { bootstrap } from "./helpers";

const clientFor = (creds: Credentials) =>
  new ApiClient("https://clip.test", creds.token, ((input: RequestInfo, init?: RequestInit) => SELF.fetch(input, init)) as typeof fetch);

async function account() {
  const owner = await bootstrap("owner");
  const pass = `rekey test ${crypto.randomUUID()}`;
  const client = clientFor(owner);
  const { vaultKey } = await unlockVault(client, pass, owner, true);
  const ring = ringOf(vaultKey, 0);
  /** Another device of the account, with a key of its own. */
  const join = async (name: string) => {
    const creds = await bootstrap(name);
    const { publicKey } = await generateDeviceKeypair(false);
    await registerDeviceKey(clientFor(creds), publicKey, { account: creds.userId, deviceId: creds.deviceId, ring });
    return creds;
  };
  const rekey = (devices: Awaited<ReturnType<typeof client.devices>>["devices"]) =>
    rekeyVault(client, { account: owner.userId, kdfSalt: owner.kdfSalt, ring }, pass, { devices });
  const revoke = (id: string) => revokeWithPassphrase(client, id, pass, owner.kdfSalt);
  return { owner, client, join, rekey, revoke };
}

const sealedFor = async (creds: Credentials) => (await clientFor(creds).sealedVaultKey()).sealed;

describe("a re-key", () => {
  it("leaves out, and names, a device that was not on the list shown", async () => {
    const { client, join, rekey } = await account();
    const phone = await join("phone");
    const { devices: shown } = await client.devices();
    const late = await join("late");

    const { unsealed } = await rekey(shown);
    expect(await sealedFor(phone)).toMatch(/^d1\./);
    expect(await sealedFor(late)).toBeNull();
    expect(unsealed.map((d) => d.name)).toContain("late");
  });

  it("leaves out a device whose key is not the one shown", async () => {
    const { client, join, rekey } = await account();
    const phone = await join("phone");
    const { devices: shown } = await client.devices();
    await clientFor(phone).setDeviceKey({ publicKey: (await generateDeviceKeypair(false)).publicKey });

    const { unsealed } = await rekey(shown);
    expect(await sealedFor(phone)).toBeNull();
    expect(unsealed.map((d) => d.id)).toContain(phone.deviceId);
  });

  it("goes ahead without a device revoked since the list was shown", async () => {
    const { client, join, rekey, revoke } = await account();
    const phone = await join("phone");
    const lost = await join("lost");
    const { devices: shown } = await client.devices();
    await revoke(lost.deviceId);

    await rekey(shown);
    expect(await sealedFor(phone)).toMatch(/^d1\./);
  });
});

it("the list says which devices get the key and which have to be added again", async () => {
  const { owner, client, join } = await account();
  const phone = await join("phone");
  const { devices } = await client.devices();
  const { receive, left } = rekeyRecipients(devices);
  expect(receive.map((d) => d.id)).toEqual([phone.deviceId]);
  expect(left.map((d) => d.id)).toEqual([owner.deviceId]);
});

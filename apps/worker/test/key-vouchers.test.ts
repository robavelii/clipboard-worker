/**
 * Vouchers for public keys (decisions §56): made by whoever holds the vault
 * key, stored by the server, and carried forward by a re-key.
 */
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { generateDeviceKeypair, generateVaultKey, verifyKeyVoucher } from "@clipsync/crypto";
import { ApiClient } from "@clipsync/client";
import { refreshVaultRing, registerDeviceKey, rekeyVault } from "@clipsync/client/rekey";
import { setUpRecovery } from "@clipsync/client/recovery";
import { currentKey, ringOf, withKey } from "@clipsync/client/ring";
import { unlockVault } from "@clipsync/client/vault";
import type { Credentials, Device } from "@clipsync/protocol";
import { api, bootstrap } from "./helpers";

const passphrase = () => `voucher test ${crypto.randomUUID()}`;

const clientFor = (creds: Credentials) =>
  new ApiClient("https://clip.test", creds.token, ((input: RequestInfo, init?: RequestInit) => SELF.fetch(input, init)) as typeof fetch);
const VOUCHER = `m1.${"A".repeat(43)}`;
const OTHER_VOUCHER = `m1.${"B".repeat(43)}`;
const KEY = `B${"Q".repeat(86)}`;
const OTHER_KEY = `B${"R".repeat(86)}`;

/** An unlocked account with two devices, both holding its vault key. */
async function account() {
  const owner = await bootstrap("owner");
  const phone = await bootstrap("phone");
  const pass = passphrase();
  const client = clientFor(owner);
  const { vaultKey } = await unlockVault(client, pass, owner.kdfSalt, null, true);
  const ring = ringOf(vaultKey, 0);
  const holder = (creds: Credentials) => ({ account: creds.userId, deviceId: creds.deviceId, ring });
  return { owner, phone, pass, client, ring, holder };
}

async function listed(creds: Credentials, id = creds.deviceId): Promise<Device> {
  const { devices } = await clientFor(creds).devices();
  return devices.find((d) => d.id === id)!;
}

const put = (creds: Credentials, body: object) =>
  api("/api/devices/me/key", { method: "PUT", token: creds.token, body });

describe("a device's voucher", () => {
  it("is published with its key, and checks out", async () => {
    const { owner, client, ring, holder } = await account();
    const { publicKey } = await generateDeviceKeypair(false);
    expect(await registerDeviceKey(client, publicKey, holder(owner))).toBe(true);
    const device = await listed(owner);
    expect(device.publicKey).toBe(publicKey);
    expect(
      await verifyKeyVoucher(
        currentKey(ring),
        { kind: "device", account: owner.userId, id: owner.deviceId, epoch: 0, publicKey },
        device.keyVoucher,
      ),
    ).toBe(true);
  });

  it("goes when the key is replaced without one, and stays when it is not", async () => {
    const { owner } = await account();
    await put(owner, { publicKey: KEY, voucher: VOUCHER, epoch: 0 });
    // A client from before vouchers registers the same key again on each start.
    await put(owner, { publicKey: KEY });
    expect((await listed(owner)).keyVoucher).toBe(VOUCHER);
    await put(owner, { publicKey: OTHER_KEY });
    expect(await listed(owner)).toMatchObject({ publicKey: OTHER_KEY, keyVoucher: null });
  });

  it("is not replaced by one for another epoch", async () => {
    const { owner } = await account();
    await put(owner, { publicKey: KEY, voucher: VOUCHER, epoch: 0 });
    expect((await put(owner, { publicKey: KEY, voucher: OTHER_VOUCHER, epoch: 4 })).status).toBe(200);
    expect((await listed(owner)).keyVoucher).toBe(VOUCHER);
  });

  it("is refused when malformed", async () => {
    const { owner } = await account();
    expect((await put(owner, { publicKey: KEY, voucher: "m1.short", epoch: 0 })).status).toBe(400);
    expect((await put(owner, { publicKey: KEY, voucher: VOUCHER })).status).toBe(400);
  });
});

describe("a re-key", () => {
  it("vouches again only for the keys it could check", async () => {
    const { owner, phone, pass, client, ring, holder } = await account();
    const stranger = await bootstrap("stranger");
    const phoneKey = await generateDeviceKeypair(false);
    await registerDeviceKey(client, (await generateDeviceKeypair(false)).publicKey, holder(owner));
    await registerDeviceKey(clientFor(phone), phoneKey.publicKey, holder(phone));
    // Published by something that does not hold the vault key.
    await put(stranger, { publicKey: (await generateDeviceKeypair(false)).publicKey, voucher: VOUCHER, epoch: 0 });

    const done = await rekeyVault(client, { account: owner.userId, kdfSalt: owner.kdfSalt, ring }, pass, await client.devices());
    const phoneAfter = await listed(owner, phone.deviceId);
    expect(
      await verifyKeyVoucher(
        currentKey(done.ring),
        { kind: "device", account: owner.userId, id: phone.deviceId, epoch: 1, publicKey: phoneKey.publicKey },
        phoneAfter.keyVoucher,
      ),
    ).toBe(true);
    expect((await listed(owner, stranger.deviceId)).keyVoucher).toBeNull();
  });

  it("is followed by each device vouching for itself, if the re-key did not", async () => {
    const { owner, phone, pass, client, ring } = await account();
    const keypair = await generateDeviceKeypair(false);
    await put(phone, { publicKey: keypair.publicKey }); // an older client
    await rekeyVault(client, { account: owner.userId, kdfSalt: owner.kdfSalt, ring }, pass, await client.devices());
    expect((await listed(phone)).keyVoucher).toBeNull();

    const next = await refreshVaultRing(clientFor(phone), keypair, phone.deviceId, ring, phone.userId);
    expect(
      await verifyKeyVoucher(
        currentKey(next),
        { kind: "device", account: phone.userId, id: phone.deviceId, epoch: 1, publicKey: keypair.publicKey },
        (await listed(phone)).keyVoucher,
      ),
    ).toBe(true);
  });

  it("carries the recovery key's voucher forward", async () => {
    const { owner, pass, client, ring } = await account();
    await setUpRecovery(client, { account: owner.userId, passphrase: pass, kdfSalt: owner.kdfSalt, vaultKey: currentKey(ring) });
    const before = await client.recoveryStatus();
    const recovery = { kind: "recovery", account: owner.userId, id: "", publicKey: before.publicKey! } as const;
    expect(await verifyKeyVoucher(currentKey(ring), { ...recovery, epoch: 0 }, before.voucher)).toBe(true);

    const done = await rekeyVault(client, { account: owner.userId, kdfSalt: owner.kdfSalt, ring }, pass, await client.devices());
    const after = await client.recoveryStatus();
    expect(await verifyKeyVoucher(currentKey(done.ring), { ...recovery, epoch: 1 }, after.voucher)).toBe(true);
  });

  it("does not vouch for a recovery key it could not check", async () => {
    const { owner, pass, client, ring } = await account();
    await setUpRecovery(client, { account: owner.userId, passphrase: pass, kdfSalt: owner.kdfSalt, vaultKey: currentKey(ring) });
    // The same key, under a vault key that is not the account's.
    const real = client.recoveryStatus.bind(client);
    client.recoveryStatus = async () => ({ ...(await real()), voucher: VOUCHER });
    await rekeyVault(client, { account: owner.userId, kdfSalt: owner.kdfSalt, ring }, pass, await client.devices());
    expect((await real()).voucher).toBeNull();
  });
});

it("a ring's newest key is the one vouched under", async () => {
  const { owner, client, ring } = await account();
  const { publicKey } = await generateDeviceKeypair(false);
  // A device ahead of the server's epoch publishes its key, not its voucher.
  const ahead = withKey(ring, 1, generateVaultKey());
  await registerDeviceKey(client, publicKey, { account: owner.userId, deviceId: owner.deviceId, ring: ahead });
  expect(await listed(owner)).toMatchObject({ publicKey, keyVoucher: null });
});

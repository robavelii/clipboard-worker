import { describe, expect, it } from "vitest";
import {
  dedupeHash,
  decryptText,
  encryptText,
  generateDeviceKeypair,
  generateVaultKey,
  isSameVaultKey,
  lockVaultKey,
  openVaultKeyForDevice,
  randomSalt,
  sealVaultKeyForDevice,
  vaultKeysFrom,
  verifyKeyVoucher,
  vouchForKey,
  type VouchedKey,
} from "../src/index";

/** A vault key a page may use but never read out (decisions §20). */
async function subject() {
  const vaultKey = generateVaultKey();
  const salt = randomSalt();
  return { vaultKey, salt, locked: await lockVaultKey(vaultKey, salt) };
}

describe("a locked vault key", () => {
  it("holds nothing that can be read out, or turned into something that can", async () => {
    const { locked } = await subject();
    const keys = Object.entries(locked) as [string, CryptoKey][];
    expect(keys.map(([name]) => name).sort()).toEqual(["chain", "dedupe", "enc", "voucher"]);
    for (const [name, key] of keys) {
      expect(key.extractable, name).toBe(false);
      for (const format of ["raw", "jwk"] as const) {
        await expect(crypto.subtle.exportKey(format, key), name).rejects.toThrow();
      }
      // A key that may derive or unwrap could hand out a copy of its product.
      expect(key.usages.filter((u) => /derive|wrap/i.test(u)), name).toEqual([]);
    }
  });

  it("reads and writes the same clips as the key it was made from", async () => {
    const { vaultKey, salt, locked } = await subject();
    const plain = await vaultKeysFrom(vaultKey, salt);
    expect(await decryptText(locked, await encryptText(plain, "one"))).toBe("one");
    expect(await decryptText(plain, await encryptText(locked, "two"))).toBe("two");
    expect(await dedupeHash(locked, "three")).toBe(await dedupeHash(plain, "three"));
  });

  it("makes and checks the same vouchers", async () => {
    const { vaultKey, salt, locked } = await subject();
    const { publicKey } = await generateDeviceKeypair(false);
    const key: VouchedKey = { kind: "device", account: "usr_1", id: "dev_1", epoch: 0, publicKey };
    expect(await vouchForKey(locked, key)).toBe(await vouchForKey(vaultKey, key));
    expect(await verifyKeyVoucher(locked, key, await vouchForKey(vaultKey, key))).toBe(true);
    const other = await lockVaultKey(generateVaultKey(), salt);
    expect(await verifyKeyVoucher(other, key, await vouchForKey(vaultKey, key))).toBe(false);
  });

  it("opens a re-key's copy sealed from it, and no other", async () => {
    const { vaultKey, salt, locked } = await subject();
    const keypair = await generateDeviceKeypair(false);
    const next = generateVaultKey();
    const device = { deviceId: "dev_1", publicKey: keypair.publicKey };
    const chained = await sealVaultKeyForDevice(device, 1, next, vaultKey);
    expect(chained).toMatch(/^d2\./);
    expect(await openVaultKeyForDevice(keypair, "dev_1", 1, chained, locked)).toBe(next);
    const other = await lockVaultKey(generateVaultKey(), salt);
    await expect(openVaultKeyForDevice(keypair, "dev_1", 1, chained, other)).rejects.toThrow();
    // And one of the older form, which needs no earlier key.
    const plain = await sealVaultKeyForDevice(device, 1, next);
    expect(await openVaultKeyForDevice(keypair, "dev_1", 1, plain, locked)).toBe(next);
  });

  it("knows the vault key it came from", async () => {
    const { vaultKey, locked } = await subject();
    expect(await isSameVaultKey(locked, vaultKey)).toBe(true);
    expect(await isSameVaultKey(locked, generateVaultKey())).toBe(false);
    expect(await isSameVaultKey(vaultKey, vaultKey)).toBe(true);
    expect(await isSameVaultKey(vaultKey, generateVaultKey())).toBe(false);
  });
});

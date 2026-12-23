import { describe, expect, it } from "vitest";
import {
  generateDeviceKeypair,
  generateVaultKey,
  verifyKeyVoucher,
  vouchForKey,
  type VouchedKey,
} from "../src/index";

async function subject(): Promise<VouchedKey> {
  const { publicKey } = await generateDeviceKeypair(false);
  return { kind: "device", account: "usr_1", id: "dev_1", epoch: 3, publicKey };
}

describe("key vouchers", () => {
  it("check out for whoever holds the same vault key", async () => {
    const vaultKey = generateVaultKey();
    const key = await subject();
    const voucher = await vouchForKey(vaultKey, key);
    expect(voucher).toMatch(/^m1\.[A-Za-z0-9_-]{43}$/);
    expect(await verifyKeyVoucher(vaultKey, key, voucher)).toBe(true);
  });

  it("can't be made without the vault key", async () => {
    const key = await subject();
    const voucher = await vouchForKey(generateVaultKey(), key);
    expect(await verifyKeyVoucher(generateVaultKey(), key, voucher)).toBe(false);
  });

  it("cover the public key, the device, the account, the epoch and the kind", async () => {
    const vaultKey = generateVaultKey();
    const key = await subject();
    const voucher = await vouchForKey(vaultKey, key);
    const other = (await generateDeviceKeypair(false)).publicKey;
    const changes: Partial<VouchedKey>[] = [
      { publicKey: other }, { id: "dev_2" }, { account: "usr_2" }, { epoch: 4 }, { kind: "recovery" },
    ];
    for (const change of changes) {
      expect(await verifyKeyVoucher(vaultKey, { ...key, ...change }, voucher), JSON.stringify(change)).toBe(false);
    }
  });

  it("keep the fields apart, whatever is in them", async () => {
    const vaultKey = generateVaultKey();
    const key = await subject();
    const voucher = await vouchForKey(vaultKey, { ...key, account: "a:b", id: "c" });
    expect(await verifyKeyVoucher(vaultKey, { ...key, account: "a", id: "b:c" }, voucher)).toBe(false);
  });

  it("are false, not an error, when missing or malformed", async () => {
    const vaultKey = generateVaultKey();
    const key = await subject();
    for (const bad of [null, undefined, "", "m1.", "m1.!!!", "m2.AAAA", "nonsense"]) {
      expect(await verifyKeyVoucher(vaultKey, key, bad)).toBe(false);
    }
  });
});

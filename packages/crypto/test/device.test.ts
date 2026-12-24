import { describe, expect, it } from "vitest";
import {
  DeviceSealError,
  exportDeviceKeypair,
  generateDeviceKeypair,
  generateVaultKey,
  importDeviceKeypair,
  openVaultKeyForDevice,
  sealVaultKeyForDevice,
} from "../src/index";
import { sealAlone } from "../src/device";

const DEVICE = "dev_phone";
/** The vault key being replaced, which both ends hold. */
const PREVIOUS = generateVaultKey();

describe("sealing the vault key to a device", () => {
  it("round-trips to the device it was sealed for", async () => {
    const device = await generateDeviceKeypair(false);
    const vaultKey = generateVaultKey();
    const sealed = await sealVaultKeyForDevice(
      { deviceId: DEVICE, publicKey: device.publicKey },
      3,
      vaultKey,
      PREVIOUS,
    );
    expect(await openVaultKeyForDevice(device, DEVICE, 3, sealed, PREVIOUS)).toBe(vaultKey);
  });

  it("never carries the vault key in the clear", async () => {
    const device = await generateDeviceKeypair(false);
    const vaultKey = generateVaultKey();
    const sealed = await sealVaultKeyForDevice(
      { deviceId: DEVICE, publicKey: device.publicKey },
      1,
      vaultKey,
      PREVIOUS,
    );
    expect(sealed.startsWith("d2.")).toBe(true);
    expect(sealed).not.toContain(vaultKey);
  });

  it("does not open for any other device's key", async () => {
    const device = await generateDeviceKeypair(false);
    const other = await generateDeviceKeypair(false);
    const sealed = await sealVaultKeyForDevice(
      { deviceId: DEVICE, publicKey: device.publicKey },
      1,
      generateVaultKey(),
      PREVIOUS,
    );
    await expect(
      openVaultKeyForDevice(other, DEVICE, 1, sealed, PREVIOUS),
    ).rejects.toBeInstanceOf(DeviceSealError);
  });

  // The server stores these per device and epoch. Binding both into the key
  // derivation means it cannot hand one device another's copy, or replay an
  // old epoch's copy as the current one.
  it("is bound to the device id", async () => {
    const device = await generateDeviceKeypair(false);
    const sealed = await sealVaultKeyForDevice(
      { deviceId: DEVICE, publicKey: device.publicKey },
      1,
      generateVaultKey(),
      PREVIOUS,
    );
    await expect(
      openVaultKeyForDevice(device, "dev_laptop", 1, sealed, PREVIOUS),
    ).rejects.toBeInstanceOf(DeviceSealError);
  });

  it("is bound to the epoch", async () => {
    const device = await generateDeviceKeypair(false);
    const sealed = await sealVaultKeyForDevice(
      { deviceId: DEVICE, publicKey: device.publicKey },
      1,
      generateVaultKey(),
      PREVIOUS,
    );
    await expect(
      openVaultKeyForDevice(device, DEVICE, 2, sealed, PREVIOUS),
    ).rejects.toBeInstanceOf(DeviceSealError);
  });

  it("survives export and import of an extractable keypair", async () => {
    const original = await generateDeviceKeypair(true);
    const stored = await exportDeviceKeypair(original);
    const restored = await importDeviceKeypair(stored);
    expect(restored.publicKey).toBe(original.publicKey);

    const vaultKey = generateVaultKey();
    const sealed = await sealVaultKeyForDevice(
      { deviceId: DEVICE, publicKey: original.publicKey },
      5,
      vaultKey,
      PREVIOUS,
    );
    expect(await openVaultKeyForDevice(restored, DEVICE, 5, sealed, PREVIOUS)).toBe(vaultKey);
  });

  it("refuses to export a non-extractable keypair", async () => {
    const device = await generateDeviceKeypair(false);
    await expect(exportDeviceKeypair(device)).rejects.toThrow();
  });

  it("rejects an envelope that is not a device seal", async () => {
    const device = await generateDeviceKeypair(false);
    await expect(
      openVaultKeyForDevice(device, DEVICE, 1, "l1.aaaa.bbbb", PREVIOUS),
    ).rejects.toBeInstanceOf(DeviceSealError);
  });
});

describe("a copy sealed from the key it replaces", () => {
  async function sealed() {
    const device = await generateDeviceKeypair(false);
    const [previous, vaultKey] = [generateVaultKey(), generateVaultKey()];
    const copy = await sealVaultKeyForDevice({ deviceId: DEVICE, publicKey: device.publicKey }, 4, vaultKey, previous);
    return { device, previous, vaultKey, copy };
  }

  it("opens for a device that holds that key", async () => {
    const { device, previous, vaultKey, copy } = await sealed();
    expect(copy).toMatch(/^d2\./);
    expect(await openVaultKeyForDevice(device, DEVICE, 4, copy, previous)).toBe(vaultKey);
  });

  it("does not open with another key, with none, or as the older form", async () => {
    const { device, previous, copy } = await sealed();
    const older = copy.replace(/^d2/, "d1");
    const refused = async (epoch: number, copy: string, previousKey?: string) =>
      expect(openVaultKeyForDevice(device, DEVICE, epoch, copy, previousKey)).rejects.toBeInstanceOf(DeviceSealError);
    await refused(4, copy, generateVaultKey());
    await refused(4, copy);
    await refused(4, older, previous);
    await refused(5, copy, previous);
  });

  it("is the only form taken, not the older one that names no earlier key", async () => {
    const { device, previous, vaultKey } = await sealed();
    const older = await sealAlone({ deviceId: DEVICE, publicKey: device.publicKey }, 4, vaultKey);
    expect(older).toMatch(/^d1\./);
    await expect(openVaultKeyForDevice(device, DEVICE, 4, older, previous)).rejects.toBeInstanceOf(DeviceSealError);
  });
});

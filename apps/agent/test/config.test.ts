/** Saving the agent's settings: whole or not at all, and never over somebody else's change. */

import { link, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApiClient } from "@clipsync/client";
import { generateVaultKey } from "@clipsync/crypto";
import {
  clearConfig,
  configDir,
  configPath,
  ensureDeviceKey,
  loadConfig,
  saveConfig,
  updateConfig,
  withRing,
  type AgentConfig,
} from "../src/config";

const [first, second, third] = [generateVaultKey(), generateVaultKey(), generateVaultKey()];
const device = (id = "dev_1"): AgentConfig =>
  withRing(
    { baseUrl: "http://127.0.0.1:1", userId: "usr_1", deviceId: id, deviceName: "desk", token: "test-token", kdfSalt: "salt" },
    { current: 0, keys: { "0": first } },
  );
const upTo = (epoch: number, keys: Record<string, string>) => ({ vaultKeys: keys, keyEpoch: epoch, vaultKey: keys[epoch]! });

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "clipsync-config-"));
  vi.stubEnv("XDG_CONFIG_HOME", home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

it("never touches the saved file until the new one is whole", async () => {
  await saveConfig(device());
  // Another name for the same bytes: writing in place would change them.
  const before = join(home, "before.json");
  await link(configPath(), before);
  await saveConfig({ ...device(), deviceName: "renamed" });
  expect((JSON.parse(await readFile(before, "utf8")) as AgentConfig).deviceName).toBe("desk");
  expect((await loadConfig())!.deviceName).toBe("renamed");
  expect(await readdir(configDir())).toEqual(["config.json"]);
});

it.skipIf(process.platform === "win32")("is readable by this user only, whatever it was before", async () => {
  await saveConfig(device());
  await rm(configPath());
  await writeFile(configPath(), "{}", { mode: 0o644 });
  await saveConfig(device());
  expect((await stat(configPath())).mode & 0o777).toBe(0o600);
});

it.skipIf(process.platform === "win32")("keeps a link to a file kept elsewhere", async () => {
  await saveConfig(device());
  const elsewhere = join(home, "elsewhere.json");
  await writeFile(elsewhere, JSON.stringify(device()));
  await rm(configPath());
  await symlink(elsewhere, configPath());
  await saveConfig({ ...device(), deviceName: "renamed" });
  expect((JSON.parse(await readFile(elsewhere, "utf8")) as AgentConfig).deviceName).toBe("renamed");
});

it("keeps a setting changed since this process read the file", async () => {
  const running = device();
  await saveConfig(running);
  await updateConfig(device(), { receiveFiles: true, receiveDir: "/tmp/in" });
  const after = await updateConfig(running, upTo(1, { "0": first, "1": second }));
  expect(await loadConfig()).toMatchObject({ receiveFiles: true, receiveDir: "/tmp/in", keyEpoch: 1, vaultKey: second });
  expect(after).toEqual(await loadConfig());
});

it("keeps vault keys another process saved, and the newest stays current", async () => {
  await saveConfig(device());
  await updateConfig(device(), upTo(2, { "0": first, "2": third }));
  await updateConfig(device(), upTo(1, { "0": first, "1": second }));
  expect(await loadConfig()).toMatchObject({ vaultKeys: { "0": first, "1": second, "2": third }, keyEpoch: 2, vaultKey: third });
});

it("keeps a key saved before there was more than one", async () => {
  const { vaultKeys: _, keyEpoch: __, ...old } = device();
  await saveConfig(old);
  await updateConfig(old, upTo(1, { "1": second }));
  expect((await loadConfig())!.vaultKeys).toEqual({ "0": first, "1": second });
});

it("leaves the file alone once it is another device's, or gone", async () => {
  await saveConfig(device("dev_2"));
  const mine = await updateConfig(device("dev_1"), upTo(1, { "0": first, "1": second }));
  expect(mine).toMatchObject({ deviceId: "dev_1", keyEpoch: 1 });
  expect(await loadConfig()).toEqual(device("dev_2"));

  await clearConfig();
  await updateConfig(device("dev_1"), { receiveFiles: true });
  expect(await loadConfig()).toBeNull();
});

it("puts back a file that was cut short", async () => {
  await saveConfig(device());
  await writeFile(configPath(), '{"baseUrl": "http://');
  await updateConfig(device(), { receiveFiles: true });
  expect(await loadConfig()).toEqual({ ...device(), receiveFiles: true });
});

it("uses the device key another process made first", async () => {
  const registered: string[] = [];
  const api = { setDeviceKey: async (key: { publicKey: string }) => void registered.push(key.publicKey) } as unknown as ApiClient;
  await saveConfig(device());
  const one = await ensureDeviceKey(device(), api);
  const two = await ensureDeviceKey(device(), api);
  expect(one.config.deviceKey).toBeDefined();
  expect(two.config.deviceKey).toEqual(one.config.deviceKey);
  expect(new Set(registered).size).toBe(1);
});

it("logging out also removes what an interrupted save left", async () => {
  await saveConfig(device());
  await writeFile(`${configPath()}.0123456789ab.tmp`, JSON.stringify(device()));
  await writeFile(join(configDir(), "tray.json"), "{}");
  await clearConfig();
  expect(await readdir(configDir())).toEqual(["tray.json"]);
});

it("is in the home folder when XDG_CONFIG_HOME is set to nothing", () => {
  vi.stubEnv("XDG_CONFIG_HOME", "");
  expect(configDir()).toBe(join(homedir(), ".config", "clipsync"));
});

/** Enrolling a machine that is enrolled already: what becomes of the device it was. */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateVaultKey } from "@clipsync/crypto";
import { configDir, loadConfig, loadTrayCredentials, saveConfig, withRing, type AgentConfig } from "../src/config";
import { retireDevice, saveEnrolment } from "../src/enrol";

let home: string;
let server: Server;
let url: string;
let answer = 200;
let signedOut: string[];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "clipsync-enrol-"));
  vi.stubEnv("XDG_CONFIG_HOME", home);
  [answer, signedOut] = [200, []];
  server = createServer((req, res) => {
    if (req.method === "DELETE" && req.url === "/api/devices/me") signedOut.push(req.headers.authorization ?? "");
    res.writeHead(answer, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((done) => server.close(done));
  await rm(home, { recursive: true, force: true });
});

const device = (n: number, more: Partial<AgentConfig> = {}): AgentConfig =>
  withRing(
    { baseUrl: url, userId: "usr_1", deviceId: `dev_${n}`, deviceName: "desk", token: `test-token-${n}`, kdfSalt: "salt", ...more },
    { current: 0, keys: { "0": generateVaultKey() } },
  );
const saveTray = () =>
  writeFile(join(configDir(), "tray.json"), JSON.stringify({ baseUrl: url, deviceId: "dev_9", deviceName: "tray", token: "test-token-9" }));

it("signs the earlier device out of the same account, and keeps the tray", async () => {
  await saveConfig(device(1));
  await saveTray();
  const next = device(2);
  const before = await saveEnrolment(next);
  expect((await loadConfig())!.deviceId).toBe("dev_2");
  // Not until the caller has moved the background service off it.
  expect(signedOut).toEqual([]);
  expect(await retireDevice(before, next)).toBe("signed-out");
  expect(signedOut).toEqual(["Bearer test-token-1"]);
  expect((await loadTrayCredentials())?.deviceId).toBe("dev_9");
});

it("keeps how this machine receives files", async () => {
  await saveConfig(device(1, { receiveFiles: true, receiveDir: "/data/in" }));
  await saveEnrolment(device(2));
  expect(await loadConfig()).toMatchObject({ deviceId: "dev_2", receiveFiles: true, receiveDir: "/data/in" });
});

it("leaves another account's device signed in, and forgets the tray that was in it", async () => {
  await saveConfig(device(1));
  await saveTray();
  const next = device(2, { userId: "usr_2" });
  expect(await retireDevice(await saveEnrolment(next), next)).toBe("other-account");
  expect(signedOut).toEqual([]);
  expect(await loadTrayCredentials()).toBeNull();
});

it("says so when the earlier device could not be signed out", async () => {
  await saveConfig(device(1));
  answer = 500;
  const next = device(2);
  expect(await retireDevice(await saveEnrolment(next), next)).toBe("still-signed-in");
});

it("counts a device that was already revoked as signed out", async () => {
  await saveConfig(device(1));
  answer = 401;
  const next = device(2);
  expect(await retireDevice(await saveEnrolment(next), next)).toBe("signed-out");
});

it("has nothing to do on a machine that wasn't enrolled", async () => {
  const next = device(1);
  expect(await saveEnrolment(next)).toBeNull();
  expect(await retireDevice(null, next)).toBeNull();
  expect(signedOut).toEqual([]);
});

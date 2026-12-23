/** The agent's log says when another device is signed out (decisions §65). */

import { afterEach, expect, it, vi } from "vitest";
import type { AgentConfig } from "../src/config";

vi.stubGlobal("__CLIPSYNC_BUILD__", "test");
const { Daemon } = await import("../src/daemon");
afterEach(() => vi.restoreAllMocks());

it("names the device and says what to do if it wasn't you", () => {
  const logged: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args) => void logged.push(args.join(" ")));
  const daemon = new Daemon({ baseUrl: "http://127.0.0.1:1", deviceId: "dev_1", token: "test-token" } as unknown as AgentConfig) as unknown as {
    handleMessage(raw: string): void;
  };
  daemon.handleMessage(
    JSON.stringify({ version: 1, eventId: "e", origin: "dev_2", timestamp: 0, type: "device.revoked", deviceId: "dev_3", deviceName: "old\u001b[2Jphone", byName: "desk\u001b[2J" }),
  );
  expect(logged.join("\n")).toMatch(/phone was signed out by another of your devices, desk/);
  expect(logged.join("\n")).toMatch(/clipsync passphrase/);
  expect(logged.join("\n")).not.toContain("\u001b");
});

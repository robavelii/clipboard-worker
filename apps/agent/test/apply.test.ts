/**
 * What the agent puts on the clipboard: only clips that prove when they were
 * copied, and only recent ones (decisions §24).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dedupeHash, encryptText, generateVaultKey, randomSalt } from "@clipsync/crypto";
import { currentKeys, readClip, ringKeysFrom, ringOf, sealText } from "@clipsync/client/ring";
import type { ClipboardBackend } from "../src/clipboard";
import type { AgentConfig } from "../src/config";

vi.stubGlobal("__CLIPSYNC_BUILD__", "test");
const { Daemon } = await import("../src/daemon");

let written: string[];
let logged: string[];

async function daemon() {
  const salt = randomSalt();
  const vaultKey = generateVaultKey();
  const config = {
    baseUrl: "http://127.0.0.1:1",
    userId: "usr_1",
    deviceId: "dev_1",
    deviceName: "laptop",
    token: "test-token",
    kdfSalt: salt,
    vaultKey,
  } as unknown as AgentConfig;
  const d = new Daemon(config) as unknown as {
    ring: ReturnType<typeof ringOf>;
    keys: Awaited<ReturnType<typeof ringKeysFrom>>;
    clipboard: ClipboardBackend;
    apply(clip: unknown, from: string): Promise<void>;
  };
  d.ring = ringOf(vaultKey, 0);
  d.keys = await ringKeysFrom(d.ring, salt);
  d.clipboard = {
    name: "stand-in",
    imageTypes: [],
    read: async () => "",
    write: async (text: string) => void written.push(text),
  } as unknown as ClipboardBackend;
  return d;
}

/** A row as the server presents it: stored just now, whatever the envelope says. */
const row = (sealed: object) => ({
  id: "clip_1", type: "text", deviceId: "phone", keyEpoch: 0, createdAt: Date.now(), ...sealed,
});

beforeEach(() => {
  written = [];
  logged = [];
  vi.spyOn(console, "log").mockImplementation((...args) => void logged.push(args.join(" ")));
});
afterEach(() => vi.restoreAllMocks());

describe("clips from other devices", () => {
  it("applies a fresh copy", async () => {
    const d = await daemon();
    await d.apply(row(await sealText(d.keys, "usr_1", "phone", "fresh")), "phone");
    expect(written).toEqual(["fresh"]);
  });

  it("leaves an old copy in history", async () => {
    const d = await daemon();
    const old = await sealText(d.keys, "usr_1", "phone", "yesterday", Date.now() - 86_400_000);
    await d.apply(row(old), "phone");
    expect(written).toEqual([]);
  });

  it("leaves a v1 clip in history, since it can't say when it was copied", async () => {
    const d = await daemon();
    const keys = currentKeys(d.keys);
    const v1 = row({ envelope: await encryptText(keys, "from before v2"), contentHash: await dedupeHash(keys, "from before v2") });
    await d.apply(v1, "phone");
    expect(written).toEqual([]);
    expect(logged.join("\n")).toContain("no copy time");
    // Still readable: history shows it as before.
    expect((await readClip(d.keys, v1 as never, "usr_1")).text).toBe("from before v2");
  });
});

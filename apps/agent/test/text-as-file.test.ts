/**
 * Telling copied files from copied text (decisions §28): a backend that takes
 * text for a file, as macOS's AppleScript did, and an app that copies a file
 * without its name as text beside it.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateVaultKey, randomSalt } from "@clipsync/crypto";
import { readClip, ringKeysFrom, ringOf } from "@clipsync/client/ring";
import type { ClipboardBackend } from "../src/clipboard";
import type { AgentConfig } from "../src/config";

const uploads = vi.hoisted(() => [] as string[]);
vi.mock("@clipsync/client/files", async (original) => ({
  ...((await original()) as object),
  uploadFile: async (_api: unknown, _keys: unknown, _user: string, _device: string, file: { name: string }) => {
    uploads.push(file.name);
    return { deduped: false };
  },
}));
vi.stubGlobal("__CLIPSYNC_BUILD__", "test");
const { Daemon, filesTag } = await import("../src/daemon");

let sent: string[];

async function daemon(text: string, files: string[]) {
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
  const d = new Daemon(config, {}) as unknown as {
    ring: ReturnType<typeof ringOf>;
    keys: Awaited<ReturnType<typeof ringKeysFrom>>;
    clipboard: ClipboardBackend;
    receivedTag: string | null;
    api: unknown;
    poll(afterChange?: boolean): Promise<void>;
  };
  d.ring = ringOf(vaultKey, 0);
  d.keys = await ringKeysFrom(d.ring, salt);
  d.clipboard = {
    name: "stand-in",
    read: async () => text,
    write: async () => undefined,
    readFiles: async () => files,
  };
  d.api = {
    createClip: async (sealed: { envelope: string; contentHash: string; keyEpoch: number }) => {
      const clip = { id: "c", type: "text", deviceId: "dev_1", createdAt: Date.now(), ...sealed };
      sent.push((await readClip(d.keys, clip as never, "usr_1")).text!);
      return { deduped: false };
    },
  };
  return d;
}

beforeEach(() => {
  sent = [];
  uploads.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => void vi.restoreAllMocks());

const folder = () => mkdtempSync(join(tmpdir(), "clipsync-files-"));

it("sends text whose supposed file doesn't exist", async () => {
  await (await daemon("86 characters", [join(folder(), "86 characters")])).poll(true);
  expect(sent).toEqual(["86 characters"]);
  expect(uploads).toEqual([]);
});

it("still sends a copied file as a file, not its name", async () => {
  const file = join(folder(), "notes.txt");
  writeFileSync(file, "hello");
  await (await daemon("notes.txt", [file])).poll(true);
  expect(uploads).toEqual(["notes.txt"]);
  expect(sent).toEqual([]);
});

it("sends a copied file that came without any text", async () => {
  const file = join(folder(), "report.pdf");
  writeFileSync(file, "hello");
  await (await daemon("", [file])).poll(true);
  expect(uploads).toEqual(["report.pdf"]);
  expect(sent).toEqual([]);
});

it("doesn't send back a file it received, which has no text beside it", async () => {
  const file = join(folder(), "report.pdf");
  writeFileSync(file, "hello");
  const d = await daemon("", [file]);
  d.receivedTag = await filesTag([file]);
  await d.poll(true);
  expect(uploads).toEqual([]);
});

// macOS can hand an accented name back decomposed: é as e and an accent.
it("knows a file by either spelling of its name", async () => {
  const file = join(folder(), "café.pdf");
  expect(await filesTag([file.normalize("NFD")])).toBe(await filesTag([file.normalize("NFC")]));
});

// macOS refuses the agent some folders until it is allowed in.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "doesn't send the name of a file it may not look at",
  async () => {
    const locked = join(folder(), "locked");
    mkdirSync(locked);
    const file = join(locked, "salary.pdf");
    writeFileSync(file, "hello");
    chmodSync(locked, 0);
    await (await daemon("salary.pdf", [file])).poll(true);
    chmodSync(locked, 0o700);
    expect(sent).toEqual([]);
  },
);

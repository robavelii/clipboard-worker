/** The clipboard ends with the newest copy, however long an older one takes to arrive. */

import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateBlobKey, generateVaultKey, randomSalt } from "@clipsync/crypto";
import { ringKeysFrom, ringOf, sealFile, sealText } from "@clipsync/client/ring";
import type { AgentConfig } from "../src/config";

/** Downloads wait here until a test lets them finish. */
const downloads = vi.hoisted(() => [] as (() => void)[]);
vi.mock("@clipsync/client/files", async (original) => ({
  ...((await original()) as object),
  downloadFile: () => new Promise((done) => downloads.push(() => done({ bytes: new Uint8Array([1, 2, 3]) }))),
}));
vi.stubGlobal("__CLIPSYNC_BUILD__", "test");
const { Daemon } = await import("../src/daemon");

const PNG = { name: "a.png", mime: "image/png", size: 3, sha256: "ab", chunks: 1, blobId: "b" };

async function device() {
  const salt = randomSalt();
  const vaultKey = generateVaultKey();
  const board: string[] = [];
  const d = new Daemon({
    baseUrl: "http://127.0.0.1:1", userId: "usr_1", deviceId: "me", deviceName: "me", token: "test-token", kdfSalt: salt, vaultKey,
  } as unknown as AgentConfig) as any;
  d.ring = ringOf(vaultKey, 0);
  d.keys = await ringKeysFrom(d.ring, salt);
  const dir = await mkdtemp(join(tmpdir(), "clip-order-"));
  d.receive = { on: true, dir };
  d.clipboard = {
    name: "stand-in",
    imageTypes: ["image/png"],
    read: async () => board.at(-1) ?? "",
    write: async (text: string) => void board.push(text),
    readImage: async () => null,
    writeImage: async () => void board.push("<image>"),
    writeFilePath: async () => void board.push("<file>"),
  };
  d.api.createClip = async () => ({ deduped: false });
  const arrive = (sealed: object, type: string) =>
    d.handleMessage(JSON.stringify({
      type: "clip.created", origin: "phone",
      clip: { id: "c", type, deviceId: "phone", keyEpoch: 0, createdAt: Date.now(), ...sealed },
    }));
  return {
    d, board, dir,
    text: async (text: string) => arrive(await sealText(d.keys, "usr_1", "phone", text), "text"),
    file: async (type: "image" | "file") => {
      const started = downloads.length;
      arrive(await sealFile(d.keys, "usr_1", "phone", type, { ...PNG, key: generateBlobKey() }), type);
      await expect.poll(() => downloads.length).toBe(started + 1);
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 60));
beforeEach(() => {
  downloads.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it("keeps newer text when an older image finishes downloading", async () => {
  const { board, file, text } = await device();
  await file("image");
  await text("newer text");
  await expect.poll(() => board).toEqual(["newer text"]);
  downloads[0]!();
  await settle();
  expect(board).toEqual(["newer text"]);
});

it("keeps the newer of two images, whichever arrives last", async () => {
  const { board, file } = await device();
  await file("image");
  await file("image");
  downloads[1]!();
  await expect.poll(() => board).toEqual(["<image>"]);
  downloads[0]!();
  await settle();
  expect(board).toEqual(["<image>"]);
});

it("still saves an older file, without taking the clipboard", async () => {
  const { board, dir, file, text } = await device();
  await file("file");
  await text("newer text");
  await expect.poll(() => board).toEqual(["newer text"]);
  downloads[0]!();
  await expect.poll(() => readdir(dir)).toHaveLength(1);
  await settle();
  expect(board).toEqual(["newer text"]);
});

it("keeps what was copied here while an older image was downloading", async () => {
  const { d, board, file } = await device();
  await file("image");
  board.push("copied here");
  await d.poll(true);
  downloads[0]!();
  await settle();
  expect(board).toEqual(["copied here"]);
});

it("keeps a secret copied here meanwhile, though it is never sent", async () => {
  const { d, board, file } = await device();
  d.clipboard.isSecret = async () => true;
  await file("image");
  board.push("a secret");
  await d.poll(true);
  downloads[0]!();
  await settle();
  expect(board).toEqual(["a secret"]);
});

it("still applies an image that is newer than the text before it", async () => {
  const { board, file, text } = await device();
  await text("older text");
  await file("image");
  downloads[0]!();
  await expect.poll(() => board).toEqual(["older text", "<image>"]);
});

it("writes one clip at a time, in order", async () => {
  const { d, board, text } = await device();
  const write = d.clipboard.write;
  let slow = true;
  d.clipboard.write = async (value: string) => {
    if (slow) {
      slow = false;
      await settle();
    }
    await write(value);
  };
  await text("first");
  await expect.poll(() => slow).toBe(false);
  await text("second");
  await expect.poll(() => board.length).toBe(2);
  expect(board).toEqual(["first", "second"]);
});

it("doesn't let a write that never finishes hold up the next clip", async () => {
  const { d, board, text } = await device();
  const write = d.clipboard.write;
  d.clipboard.write = () => new Promise(() => {});
  await text("stuck");
  await expect.poll(() => d.writing).toBe(true);
  d.clipboard.write = write;
  d.landingWaitMs = 50;
  await text("next");
  await expect.poll(() => board).toEqual(["next"]);
  expect(d.writing).toBe(false);
});

/**
 * Copies their app marked secret, as password managers do: never sent
 * (decisions §55). The clipboard is a stand-in; the backends' own checks are
 * in clipboard.test.ts and native-clipboard.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateVaultKey, randomSalt } from "@clipsync/crypto";
import { readClip, ringKeysFrom, ringOf, sealText } from "@clipsync/client/ring";
import type { ClipboardBackend } from "../src/clipboard";
import type { AgentConfig } from "../src/config";

const uploads = vi.hoisted(() => [] as string[]);
vi.mock("@clipsync/client/files", async (original) => ({
  ...((await original()) as object),
  uploadFile: async (_api: unknown, _keys: unknown, _user: string, _device: string, file: { mime: string }) => {
    uploads.push(file.mime);
    return { deduped: false };
  },
}));
const found = vi.hoisted(() => ({ clipboard: null as unknown }));
vi.mock("../src/clipboard", async (original) => ({
  ...((await original()) as object),
  detectClipboard: async () => found.clipboard,
}));
vi.stubGlobal("__CLIPSYNC_BUILD__", "test");
const { Daemon } = await import("../src/daemon");

/** What the stand-in clipboard holds. */
let board: { text: string; image?: Uint8Array; secret: boolean | Error };
let sent: string[];
let logged: string[];

async function daemon(options: { pushCurrent?: boolean } = {}) {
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
  const clipboard: ClipboardBackend = {
    name: "stand-in",
    imageTypes: ["image/png"],
    read: async () => board.text,
    write: async (text) => void (board = { text, secret: false }),
    readImage: async () => (board.image ? { bytes: board.image, mime: "image/png" } : null),
    isSecret: async () => {
      if (board.secret instanceof Error) throw board.secret;
      return board.secret;
    },
  };
  found.clipboard = clipboard;
  // The private parts a poll needs, without a server to connect to.
  const d = new Daemon(config, options) as unknown as {
    ring: ReturnType<typeof ringOf>;
    keys: Awaited<ReturnType<typeof ringKeysFrom>>;
    clipboard: ClipboardBackend;
    api: unknown;
    connect: () => void;
    start(): Promise<void>;
    stop(): void;
    poll(afterChange?: boolean): Promise<void>;
    apply(clip: unknown, from: string): Promise<void>;
  };
  d.ring = ringOf(vaultKey, 0);
  d.keys = await ringKeysFrom(d.ring, salt);
  d.clipboard = clipboard;
  d.connect = () => undefined;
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
  board = { text: "", secret: false };
  sent = [];
  logged = [];
  uploads.length = 0;
  vi.spyOn(console, "log").mockImplementation((...args) => void logged.push(args.join(" ")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const password = `not-a-password-${crypto.randomUUID()}`;

describe("a copy marked secret", () => {
  it("is not sent, and the next ordinary copy is", async () => {
    const d = await daemon();
    board = { text: password, secret: true };
    await d.poll(true);
    await d.poll(true);
    expect(sent).toEqual([]);
    board = { text: "ordinary", secret: false };
    await d.poll(true);
    expect(sent).toEqual(["ordinary"]);
  });

  it("is mentioned in the log once, without its content", async () => {
    const d = await daemon();
    board = { text: password, secret: true };
    await d.poll(true);
    await d.poll(true);
    expect(logged.filter((line) => /secret/.test(line))).toHaveLength(1);
    expect(logged.join("\n")).not.toContain(password);
  });

  it("is not sent when it is an image", async () => {
    const d = await daemon();
    board = { text: "", image: new Uint8Array([1, 2, 3]), secret: true };
    await d.poll(true);
    expect(uploads).toEqual([]);
    board = { text: "", image: new Uint8Array([4, 5, 6]), secret: false };
    await d.poll(true);
    expect(uploads).toEqual(["image/png"]);
  });

  it("is not sent at start with --push-current", async () => {
    const d = await daemon({ pushCurrent: true });
    board = { text: password, secret: true };
    try {
      await d.start();
      expect(sent).toEqual([]);
    } finally {
      d.stop();
    }
  });

  it("is sent when CLIPSYNC_SECRETS=on asks for it", async () => {
    vi.stubEnv("CLIPSYNC_SECRETS", "on");
    const d = await daemon();
    board = { text: password, secret: true };
    await d.poll(true);
    expect(sent).toEqual([password]);
  });
});

describe("a copy that could not be checked", () => {
  it("waits until it can be", async () => {
    const d = await daemon();
    board = { text: "ordinary", secret: new Error("timed out") };
    await d.poll(true);
    expect(sent).toEqual([]);
    board = { text: "ordinary", secret: false };
    await d.poll(true);
    expect(sent).toEqual(["ordinary"]);
  });

  // A password manager clears the clipboard after a few seconds. Cleared
  // between the read and the check, the clipboard no longer says "secret".
  it("is not sent when the clipboard changed under the check", async () => {
    const d = await daemon();
    board = { text: password, secret: true };
    d.clipboard.isSecret = async () => {
      board = { text: "", secret: false };
      return false;
    };
    await d.poll(true);
    expect(sent).toEqual([]);
  });
});

// Another device's clip can land while the check is out. It is on the
// clipboard now, and must not be sent back as if it were copied here.
describe("a clip from another device that lands during the check", () => {
  for (const [what, image] of [["text", undefined], ["an image", new Uint8Array([1, 2, 3])]] as const) {
    for (const secret of [true, false]) {
      it(`is not echoed, over ${what} ${secret ? "marked secret" : "not marked"}`, async () => {
        const d = await daemon();
        board = { text: image ? "" : "copied here", image, secret };
        d.clipboard.isSecret = async () => {
          d.clipboard.isSecret = async () => false;
          const sealed = await sealText(d.keys, "usr_1", "phone", "from the phone");
          await d.apply({ id: "c2", type: "text", deviceId: "phone", createdAt: Date.now(), ...sealed }, "phone");
          return secret;
        };
        await d.poll(true);
        expect(board.text).toBe("from the phone");
        await d.poll(true);
        expect(sent).toEqual([]);
        expect(uploads).toEqual([]);
      });
    }
  }
});

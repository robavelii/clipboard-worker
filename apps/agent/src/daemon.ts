/**
 * The sync loop: watch the local clipboard, push encrypted changes, and apply
 * changes pushed by other devices.
 *
 * The whole design problem here is echo suppression. Writing a remote clip to
 * the local clipboard looks exactly like the user copying something, so
 * without care two devices will ping-pong a single copy forever. Two guards:
 *
 *   1. Events carry an `origin` device id; a device ignores its own.
 *   2. `lastHandled` records the hash of whatever content this agent last
 *      uploaded *or* applied, so the next poll recognises it and stays quiet.
 *
 * A third guard covers the gap between those two: a poll whose read started
 * before a remote clip was applied carries the *old* clipboard, and must not
 * push it -- see `applied`.
 *
 * A re-key changes the key every dedupe hash is taken under, so picking one
 * up (see `refresh`) re-primes those guards under the new key.
 *
 * Events are not queued for a device that is offline, so a reconnect also
 * catches up on the newest clip -- see `catchUp`.
 *
 * Where the clipboard can say it changed (decisions §36), a change is read
 * once it goes quiet and pushed at once; a slow poll remains, to catch what
 * the events miss. Elsewhere the clipboard is polled, and a change must hold
 * for two polls before it is pushed.
 */

import { readFile, realpath, stat } from "node:fs/promises";
import { basename } from "node:path";
import {
  MAX_ENVELOPE_BYTES,
  MAX_FILE_BYTES,
  PING_FRAME,
  REVOKED_CLOSE_CODE,
  R2_BUDGET_ERROR,
  AGENT_OUTDATED_ERROR,
  STALE_EPOCH_ERROR,
  type Clip,
  type ServerMessage,
} from "@clipsync/protocol";
import {
  DecryptError,
  dedupeHash,
  sha256Hex,
  type DeviceKeypair,
} from "@clipsync/crypto";
import { downloadFile, uploadFile } from "@clipsync/client/files";
import { ApiClient, ApiRequestError } from "@clipsync/client";
import { NoSealedKeyError } from "@clipsync/client/rekey";
import {
  currentKeys,
  readClip,
  sealText,
  type OpenedClip,
  ringKeysFrom,
  type RingKeys,
  type VaultRing,
} from "@clipsync/client/ring";
import {
  detectClipboard,
  type ClipboardBackend,
  type ClipboardImage,
  type ClipboardWatch,
} from "./clipboard";
import {
  ensureDeviceKey,
  refreshRing,
  resolveVaultRing,
  storedRing,
  type AgentConfig,
} from "./config";
import { extensionFor, mimeFor } from "./mime";
import { printable } from "./printable";
import { receiveSettings, saveReceived, type ReceiveSettings } from "./receive";

const POLL_INTERVAL_MS = 600;
/**
 * After a change event, how long the clipboard must stay quiet before it is
 * read. A copy is often several writes in a burst (plain text, then rich
 * text; a clipboard manager taking ownership again); this reads the last.
 */
const CHANGE_QUIET_MS = 100;
/**
 * The poll that remains while change events arrive. It only checks that
 * none was missed; the events do the syncing.
 */
const SAFETY_POLL_MS = 5_000;
/**
 * How recent an event must be for a change the safety poll finds to count
 * as announced (its read may simply be waiting out the quiet time).
 */
const MISS_GRACE_MS = 2_000;
const PING_INTERVAL_MS = 30_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/**
 * How old a clip missed while disconnected may be and still land on the
 * clipboard after a reconnect. Long enough for a laptop lid closed over a
 * copy on the phone; short enough that yesterday's clip never overwrites
 * whatever is on the clipboard now.
 */
const CATCH_UP_WINDOW_MS = 10 * 60 * 1000;
/**
 * The oldest authenticated copy time a clip may carry and still be applied.
 * A real copy reaches here in seconds; the slack is for clocks that
 * disagree and for catch-up, whose own window is the same.
 */
const REPLAY_WINDOW_MS = CATCH_UP_WINDOW_MS;

/**
 * Images and copied files are looked for only when the clipboard holds no
 * text, and only on every third poll (about 2 s): reading an image means
 * fetching and hashing the whole picture, which is not worth doing ten
 * times a second.
 */
const IMAGE_POLL_EVERY = 3;

/**
 * The largest image another device's copy puts on this clipboard, in bytes.
 * Anything bigger is still uploaded, up to MAX_FILE_BYTES, but stays in
 * history for the web UI or `clipsync get`, rather than every device
 * downloading it unasked.
 */
const MAX_CLIPBOARD_IMAGE_BYTES = 5 * 1024 * 1024;

/** Files sent from one copy in a file manager; a folder's worth is not a clip. */
const MAX_COPIED_FILES = 10;

const kb = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : bytes >= 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${bytes} B`;

/** Echo-guard tags for images: their digest, apart from text's HMAC tags. */
const imageTag = (sha256: string) => `img:${sha256}`;

/**
 * Echo-guard tag for a copy of files with no text beside it (Windows
 * Explorer): the paths, sizes and times, so the same copy is sent once.
 */
async function filesTag(paths: string[]): Promise<string> {
  const seen = await Promise.all(
    paths.map(async (path) => {
      // Real paths: macOS hands /var/... back as /private/var/..., and a
      // file this agent put on the clipboard must read back as the same.
      const real = await realpath(path).catch(() => path);
      const info = await stat(real).catch(() => null);
      return [real, info?.size ?? null, info?.mtimeMs ?? null];
    }),
  );
  return `files:${await sha256Hex(new TextEncoder().encode(JSON.stringify(seen)))}`;
}

/** Tags that are plain digests, not keyed by the vault, and so survive a re-key. */
const isDigestTag = (tag: string) => tag.startsWith("img:") || tag.startsWith("files:");

/** A browser's "Copy image" in Firefox offers the image and its address as text. */
const isLoneUrl = (text: string) => /^https?:\/\/\S+$/.test(text.trim());

export interface DaemonOptions {
  /** Push whatever is already on the clipboard when the agent starts. */
  pushCurrent?: boolean;
  verbose?: boolean;
  /**
   * Called once the server has made clear this device is revoked. The daemon
   * has already stopped; retrying would only hammer the API with a token
   * that will never work again.
   */
  onRevoked?: () => void;
  /**
   * Called once the vault has been re-keyed without a copy for this device.
   * Like revocation, nothing short of enrolling again fixes it.
   */
  onStranded?: () => void;
  /**
   * Called when the server refuses this release's writes as too old (at
   * most once an hour). The agent keeps applying other devices' copies.
   */
  onOutdated?: () => void;
}

export function log(...args: unknown[]): void {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

/** Once `work` is done, however it went, or `ms` have passed. */
async function settledWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    work.catch(() => undefined),
    new Promise((done) => (timer = setTimeout(done, ms))),
  ]);
  clearTimeout(timer);
}

export class Daemon {
  private readonly api: ApiClient;
  /** Every vault key this device holds; clips are written under the current one. */
  private ring!: VaultRing;
  private keys!: RingKeys;
  private deviceKey: DeviceKeypair | null = null;
  /** One key refresh at a time; concurrent triggers share it. */
  private refreshing: Promise<void> | null = null;
  private clipboard!: ClipboardBackend;

  /** Hash of the content this agent last uploaded or applied. */
  private lastHandled: string | null = null;
  /** New content seen on the last poll, waiting to prove it has settled. */
  private candidate: string | null = null;

  /**
   * Bumped every time a remote clip is written to the local clipboard.
   *
   * A poll snapshots it before reading. If it moved by the time the read
   * returns, the read may predate the write -- it holds the clipboard as it
   * was, and pushing that would bump the old clip back to the top of history
   * and onto every other device's clipboard.
   */
  private applied = 0;

  /**
   * Copies in the order they were made known here: each clip from another
   * device takes a turn as it arrives, each copy made here as it is handled.
   * A download can finish long after newer copies, so what a clip is written
   * over is decided by turn, not by who is ready first.
   */
  private turns = 0;
  /** The turn of the copy the clipboard holds. */
  private shown = 0;
  /** The last clip queued for the clipboard: settled once it is written. */
  private landing: Promise<unknown> = Promise.resolve();
  /** How long a clip waits for the one before it: a write can hang for good. */
  private landingWaitMs = 30_000;

  /**
   * When the local clipboard last changed to something new, by this clock.
   * A clip missed while disconnected is older than that is stale news.
   */
  private localChangedAt = 0;
  /** Whether a socket has been ready before: the next ready is a reconnect. */
  private connectedBefore = false;

  /** Whether images sync through the clipboard (CLIPSYNC_IMAGES=off stops it). */
  private readonly images: boolean;
  /** Whether files copied in a file manager are sent (CLIPSYNC_FILES=off stops it). */
  private readonly files: boolean;
  /** Whether copies marked secret are sent like any other (CLIPSYNC_SECRETS=on). */
  private readonly secrets: boolean;
  /** Whether the last check for a secret mark failed, so it is logged once. */
  private secretUnknown = false;
  /** Whether other devices' files are saved here and put on the clipboard. */
  private readonly receive: ReceiveSettings;
  /**
   * The tag of the file this agent last saved and put on the clipboard. Read
   * back, it is that file, not a copy to send.
   */
  private receivedTag: string | null = null;
  private imageTick = 0;

  /** One poll at a time: a slow read must not stack another behind it. */
  private polling = false;
  /** A remote clip is being written: reads now would see it half-done. */
  private writing = false;
  /** A change event arrived while busy: read again once free. */
  private recheck = false;

  /** Change events from the clipboard, where it offers them. */
  private watch: ClipboardWatch | null = null;
  private quietTimer: NodeJS.Timeout | null = null;
  private lastEventAt = 0;
  /**
   * The tag last read after a change event. A safety poll that finds
   * anything else, with no event to account for it, means the events miss
   * copies here, and polling takes over.
   */
  private eventSeen: string | null = null;
  /** When "this release is too old" was last logged. */
  private outdatedSaidAt = 0;

  private socket: WebSocket | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = RECONNECT_MIN_MS;
  private stopped = false;

  constructor(
    private config: AgentConfig,
    private readonly options: DaemonOptions = {},
  ) {
    this.api = new ApiClient(config.baseUrl, config.token);
    const off = (value: string | undefined) => /^(0|off|false|no)$/i.test(value ?? "");
    this.images = !off(process.env.CLIPSYNC_IMAGES);
    this.files = !off(process.env.CLIPSYNC_FILES);
    this.secrets = /^(1|on|true|yes)$/i.test(process.env.CLIPSYNC_SECRETS ?? "");
    this.receive = receiveSettings(config);
  }

  async start(): Promise<void> {
    this.ring = await resolveVaultRing(this.config, this.api);
    this.keys = await ringKeysFrom(this.ring, this.config.kdfSalt);
    this.clipboard = await detectClipboard();

    // Register this device's key so a re-key can reach it, then catch up on
    // any re-key that happened while the agent was not running.
    try {
      const ensured = await ensureDeviceKey(this.config, this.api);
      this.config = ensured.config;
      this.deviceKey = ensured.keypair;
    } catch (err) {
      if (this.isRevocation(err)) return;
      log("could not register this device's key:", err instanceof Error ? err.message : err);
    }
    if (storedRing(this.config)) await this.refresh();
    if (this.stopped) return;

    log(
      `clipsync agent ${__CLIPSYNC_BUILD__} ready — device "${this.config.deviceName}" via ${this.clipboard.name}`,
    );
    if (this.receive.on) {
      log(
        this.clipboard.writeFilePath
          ? `receiving files into ${this.receive.dir}`
          : `cannot put files on the ${this.clipboard.name} clipboard -- files stay in history`,
      );
    }

    // Prime the echo guard so a restart does not re-upload the clipboard the
    // user copied before the agent was running.
    const current = await this.readClipboard();
    if (current) {
      const hash = await dedupeHash(currentKeys(this.keys), current);
      if (!this.options.pushCurrent) this.lastHandled = hash;
      else if (await this.maySend(hash, this.applied, current)) await this.push(current, hash);
    } else {
      const files = await this.readFilesWithoutText();
      const image = files.length ? null : await this.readImage();
      if (files.length) this.lastHandled = await filesTag(files);
      else if (image) this.lastHandled = imageTag(await sha256Hex(image.bytes));
    }

    this.connect();
    await this.startWatching();
  }

  /**
   * Use the clipboard's change events if it has them and they are not
   * turned off (CLIPSYNC_WATCH=off); otherwise poll.
   */
  private async startWatching(): Promise<void> {
    const off = /^(0|off|false|no)$/i.test(process.env.CLIPSYNC_WATCH ?? "");
    if (!off && this.clipboard.watch) {
      try {
        const watch = await this.clipboard.watch(
          () => this.changed(),
          (why) => this.stopWatching(`clipboard change events stopped (${why})`),
        );
        if (this.stopped) {
          watch.stop();
          return;
        }
        this.watch = watch;
        this.eventSeen = this.lastHandled;
        log(`watching the clipboard for changes (${watch.via})`);
        this.pollEvery(SAFETY_POLL_MS);
        // A copy made while the watcher was starting announced itself to
        // nobody: look once now, as if an event had come.
        this.changed();
        return;
      } catch (err) {
        log(
          `no clipboard change events here (${err instanceof Error ? err.message : err}) -- polling every ${POLL_INTERVAL_MS} ms`,
        );
      }
    }
    this.pollEvery(POLL_INTERVAL_MS);
  }

  /** Back to polling: the events stopped, or missed a copy. */
  private stopWatching(why: string): void {
    if (this.stopped || !this.watch) return;
    this.watch.stop();
    this.watch = null;
    log(`${why} -- polling every ${POLL_INTERVAL_MS} ms instead`);
    this.pollEvery(POLL_INTERVAL_MS);
  }

  private pollEvery(ms: number): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, ms);
  }

  /** A change event: read once the clipboard has been quiet for a moment. */
  private changed(): void {
    if (this.stopped) return;
    this.lastEventAt = Date.now();
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => {
      this.quietTimer = null;
      void this.poll(true);
    }, CHANGE_QUIET_MS);
  }

  /**
   * Whether a safety poll's read is a copy no event announced: new, not
   * what the last event's read found, and no event just now.
   */
  private missed(tag: string): boolean {
    if (!this.watch || tag === this.lastHandled || tag === this.eventSeen) return false;
    return Date.now() - this.lastEventAt > MISS_GRACE_MS;
  }

  /** A safety poll's read, checked against the events. */
  private seen(tag: string, afterChange: boolean): void {
    if (afterChange) this.eventSeen = tag;
    else if (this.missed(tag)) this.stopWatching("the clipboard changed without a change event");
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.watch?.stop();
    this.watch = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.socket?.close(1000, "shutdown");
    this.socket = null;
    this.clipboard?.close?.();
  }

  /* ---------------------------- local -> cloud --------------------------- */

  private async readFiles(): Promise<string[]> {
    if (!this.files || !this.clipboard.readFiles) return [];
    try {
      return await this.clipboard.readFiles();
    } catch (err) {
      if (this.options.verbose) log("clipboard file read failed:", err);
      return [];
    }
  }

  /** Files on a clipboard that holds no text, where a file copy can. */
  private async readFilesWithoutText(): Promise<string[]> {
    return this.clipboard.filesOfferText ? [] : this.readFiles();
  }

  private async readImage(): Promise<ClipboardImage | null> {
    if (!this.images || !this.clipboard.readImage) return null;
    try {
      return await this.clipboard.readImage();
    } catch (err) {
      if (this.options.verbose) log("clipboard image read failed:", err);
      return null;
    }
  }

  private async readClipboard(): Promise<string> {
    try {
      return await this.clipboard.read();
    } catch (err) {
      if (this.options.verbose) log("clipboard read failed:", err);
      return "";
    }
  }

  /**
   * Whether new content may leave this machine: not when the app it came
   * from marked it secret, as password managers do (decisions §55). Asked
   * once per copy, just before sending it.
   *
   * The clipboard can change between the read and the check -- a password
   * manager clears it after a few seconds, and what is left is not marked --
   * so text is read again: the check counts only if it still holds. And a
   * remote clip can land meanwhile (`generation` moves), which makes this
   * copy stale and the echo guard the remote clip's: leave both alone.
   */
  private async maySend(tag: string, generation: number, text?: string): Promise<boolean> {
    if (this.secrets || !this.clipboard.isSecret) return true;
    try {
      const secret = await this.clipboard.isSecret();
      if (generation !== this.applied) return false;
      if (secret) {
        this.lastHandled = tag;
        this.shown = ++this.turns;
        log("skipped a copy its app marked as secret");
        return false;
      }
      this.secretUnknown = false;
    } catch (err) {
      // Not sent, and not marked as handled: a later poll asks again.
      if (!this.secretUnknown) {
        log(
          "could not tell whether a copy is marked secret, so it waits:",
          err instanceof Error ? err.message : err,
        );
      }
      this.secretUnknown = true;
      return false;
    }
    if (text !== undefined && (await this.readClipboard()) !== text) return false;
    return generation === this.applied;
  }

  /**
   * Read the clipboard and push what is new.
   *
   * Some copies are several writes in quick succession -- clipboard managers
   * re-owning the selection, apps that set plain text and then rich text, a
   * quick copy corrected by a second one. Only the value that stuck should
   * be uploaded, rather than every intermediate one landing on the other
   * devices and in history. After a change event (`afterChange`) the quiet
   * time has already waited for that; a poll instead pushes content once it
   * has held for two polls in a row (0.6-1.2 s in all).
   */
  private async poll(afterChange = false): Promise<void> {
    if (this.stopped) return;
    if (this.polling || this.writing) {
      if (afterChange) this.recheck = true;
      return;
    }
    this.polling = true;
    try {
      const generation = this.applied;
      const text = await this.readClipboard();
      if (!text) {
        await this.pollBinary(generation, afterChange);
        return;
      }

      const hash = await dedupeHash(currentKeys(this.keys), text);
      // Stale: a remote clip landed while this read was in flight, so the
      // read holds what the clipboard *was* -- not even a candidate.
      if (generation !== this.applied) return;
      this.seen(hash, afterChange);
      if (!this.settled(hash, afterChange)) return;
      if (!(await this.maySend(hash, generation, text))) return;

      // New content has settled. Its text may only stand for what was really
      // copied: files in a file manager read as their paths (or, from Finder,
      // their names), and Firefox's "Copy image" as the image's address.
      // Checked once per copy, not per poll, so the extra reads cost nothing.
      const files = await this.readFiles();
      if (generation !== this.applied) return;
      if (files.length) {
        // Finder's text for a file is its name: this may be the file just
        // received, read back.
        if (this.receivedTag && (await filesTag(files)) === this.receivedTag) {
          this.lastHandled = hash;
          return;
        }
        await this.pushFiles(files, hash);
        return;
      }
      if (isLoneUrl(text)) {
        const image = await this.readImage();
        if (generation !== this.applied) return;
        if (image) {
          await this.pushImage(image, hash);
          return;
        }
      }
      await this.push(text, hash);
    } finally {
      this.polling = false;
      this.readAgainIfAsked();
    }
  }

  /** A change event that came while busy is read now. */
  private readAgainIfAsked(): void {
    if (!this.recheck || this.polling || this.writing) return;
    this.recheck = false;
    void this.poll(true);
  }

  /**
   * The settle rule, for text, images and files alike: true once `tag` is
   * not what this agent last pushed or applied and has been read on two
   * polls in a row -- or once, after a change event has gone quiet.
   */
  private settled(tag: string, afterChange = false): boolean {
    if (tag === this.lastHandled) {
      this.candidate = null;
      return false;
    }
    if (afterChange) {
      this.candidate = null;
      this.localChangedAt = Date.now();
      return true;
    }
    if (tag !== this.candidate) {
      this.candidate = tag;
      this.localChangedAt = Date.now();
      return false;
    }
    this.candidate = null;
    return true;
  }

  /**
   * poll() for a clipboard with no text: copied files (Windows Explorer
   * offers no text for them), else an image, keyed by digest.
   */
  private async pollBinary(generation: number, afterChange: boolean): Promise<void> {
    // Something already seen once is read again on the very next poll: that
    // second read is what lets it go, and waiting for the next third poll
    // would hold every screenshot back by another 1.2 s. After a change
    // event, look at once.
    const settling = this.candidate !== null && isDigestTag(this.candidate);
    if (!afterChange && ++this.imageTick % IMAGE_POLL_EVERY !== 0 && !settling) return;

    const files = await this.readFilesWithoutText();
    if (generation !== this.applied) return;
    if (files.length) {
      const tag = await filesTag(files);
      this.seen(tag, afterChange);
      if (tag === this.receivedTag) {
        this.lastHandled = tag;
        return;
      }
      if (this.settled(tag, afterChange) && (await this.maySend(tag, generation))) await this.pushFiles(files, tag);
      return;
    }

    const image = await this.readImage();
    if (!image) {
      // Gone before it settled: stop reading every poll for it.
      if (settling) this.candidate = null;
      return;
    }
    if (generation !== this.applied) return;
    const tag = imageTag(await sha256Hex(image.bytes));
    this.seen(tag, afterChange);
    if (this.settled(tag, afterChange) && (await this.maySend(tag, generation))) await this.pushImage(image, tag);
  }

  private async pushImage(image: ClipboardImage, tag: string): Promise<void> {
    this.lastHandled = tag;
    this.shown = ++this.turns;
    if (image.bytes.length > MAX_FILE_BYTES) {
      log(`skipped a ${kb(image.bytes.length)} image -- over the ${kb(MAX_FILE_BYTES)} file limit`);
      return;
    }
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const res = await uploadFile(this.api, this.keys, this.config.userId, this.config.deviceId, {
        name: `image-${stamp}.${extensionFor(image.mime)}`,
        mime: image.mime,
        bytes: image.bytes,
      });
      if (!res.deduped) log(`pushed an image (${kb(image.bytes.length)})`);
    } catch (err) {
      await this.uploadFailed(err, tag, "image push");
    }
  }

  /**
   * Send files copied in a file manager, each as `clipsync send` would.
   * Folders are skipped: a clip is a file, not a tree.
   */
  private async pushFiles(paths: string[], tag: string): Promise<void> {
    this.lastHandled = tag;
    this.shown = ++this.turns;
    const picked = paths.slice(0, MAX_COPIED_FILES);
    if (paths.length > picked.length) {
      log(`copied ${paths.length} files -- sending the first ${picked.length}`);
    }
    for (const path of picked) {
      const name = basename(path);
      let bytes: Uint8Array;
      try {
        const info = await stat(path);
        if (!info.isFile()) {
          log(`skipped ${name} -- only files are sent, not folders`);
          continue;
        }
        if (info.size === 0) continue;
        if (info.size > MAX_FILE_BYTES) {
          log(`skipped ${name} (${kb(info.size)}) -- over the ${kb(MAX_FILE_BYTES)} file limit`);
          continue;
        }
        bytes = new Uint8Array(await readFile(path));
      } catch (err) {
        log(`could not read ${name}:`, err instanceof Error ? err.message : err);
        continue;
      }
      try {
        const res = await uploadFile(this.api, this.keys, this.config.userId, this.config.deviceId, {
          name,
          mime: mimeFor(name),
          bytes,
        });
        if (!res.deduped) log(`pushed ${name} (${kb(bytes.length)})`);
      } catch (err) {
        // The rest would fail the same way; a retry sends them all again,
        // and the ones already in history just move to the top.
        await this.uploadFailed(err, tag, `sending ${name}`);
        return;
      }
    }
  }

  /** After a failed image or file upload: retry on a later poll, or not. */
  private async uploadFailed(err: unknown, tag: string, what: string): Promise<void> {
    if (this.isRevocation(err) || this.isOutdated(err, tag)) return;
    this.lastHandled = null;
    if (err instanceof ApiRequestError && err.code === STALE_EPOCH_ERROR) {
      await this.refresh();
      return;
    }
    // Past the R2 budget the next poll would only be refused again.
    if (err instanceof ApiRequestError && err.code === R2_BUDGET_ERROR) {
      this.lastHandled = tag;
    }
    log(`${what} failed:`, err instanceof Error ? err.message : err);
  }

  private async push(text: string, knownHash?: string): Promise<void> {
    const keys = this.keys;
    const hash = knownHash ?? (await dedupeHash(currentKeys(keys), text));
    // Claim it before the await: a slow upload must not let the poller fire
    // again and push the same content twice.
    this.lastHandled = hash;
    this.shown = ++this.turns;

    try {
      const sealed = await sealText(keys, this.config.userId, this.config.deviceId, text);
      if (sealed.envelope.length > MAX_ENVELOPE_BYTES) {
        log(`skipped ${text.length} chars — larger than the ${MAX_ENVELOPE_BYTES}B limit`);
        return;
      }

      const res = await this.api.createClip(sealed);

      if (!res.deduped) log(`pushed ${text.length} chars`);
    } catch (err) {
      if (this.isRevocation(err) || this.isOutdated(err, hash)) return;
      // Let the next poll retry: the clipboard still holds the content.
      this.lastHandled = null;
      if (err instanceof ApiRequestError && err.code === STALE_EPOCH_ERROR) {
        // The vault was re-keyed while this device was not listening. Pick
        // up the new key; the next poll pushes under it.
        await this.refresh();
        return;
      }
      log("push failed:", err instanceof Error ? err.message : err);
    }
  }

  /* ---------------------------- cloud -> local --------------------------- */

  /**
   * Open a clip, picking up a re-key first if it was written under a key
   * this device does not hold yet (the vault.rotated event may still be on
   * its way, or was missed). null for a clip that is not a new copy.
   */
  private async openFresh(clip: Clip, from: string): Promise<OpenedClip | null> {
    let opened: OpenedClip;
    try {
      opened = await readClip(this.keys, clip, this.config.userId);
    } catch (err) {
      if (!(err instanceof DecryptError) || clip.keyEpoch <= this.keys.current) {
        throw err;
      }
      await this.refresh();
      opened = await readClip(this.keys, clip, this.config.userId);
    }
    // The copy time is authenticated (v2), so an old clip cannot be passed
    // off as a new copy: the server could otherwise replay last week's clip
    // onto every clipboard. v1 clips carry no time to check, and nothing
    // writes them any more, so one arriving now is not a new copy either.
    if (opened.copiedAt === null) {
      log(`ignored a clip from ${from} with no copy time -- it stays in history`);
      return null;
    }
    if (Date.now() - opened.copiedAt > REPLAY_WINDOW_MS) {
      const minutes = Math.round((Date.now() - opened.copiedAt) / 60_000);
      log(`ignored a clip from ${from} copied ${minutes} min ago -- too old to be a new copy`);
      return null;
    }
    return opened;
  }

  /**
   * Put a clip on the clipboard, unless it already holds a newer copy: false
   * then, with nothing touched. One at a time, so two writes can't cross.
   */
  private land(turn: number, tag: string, write: () => Promise<void>): Promise<boolean> {
    const before = this.landing;
    const landed = (async () => {
      await settledWithin(before, this.landingWaitMs);
      if (turn < this.shown) return false;
      this.shown = turn;
      // Set the guards before writing: the write itself triggers a clipboard
      // change that the poller will see, and a poll already in flight holds
      // the content this write replaces.
      this.lastHandled = tag;
      this.applied++;
      // Whatever was waiting to settle has just been overwritten.
      this.candidate = null;
      this.writing = true;
      try {
        await write();
      } finally {
        this.writing = false;
        this.readAgainIfAsked();
      }
      return true;
    })();
    this.landing = landed;
    return landed;
  }

  /** `turn`: the clip's place among the copies made known here (see `turns`). */
  private async apply(clip: Clip, from: string, turn = ++this.turns): Promise<void> {
    if (clip.type === "image" && this.images && this.clipboard.writeImage) {
      await this.applyImage(clip, from, turn);
      return;
    }
    if (clip.type === "file" && this.receive.on && this.clipboard.writeFilePath) {
      await this.applyFile(clip, from, turn);
      return;
    }
    // Files, and images where they do not sync, stay in history (`clipsync
    // get`, the web UI) rather than every device downloading them unasked,
    // unless this device asked to receive them.
    if (clip.type !== "text") {
      if (this.options.verbose) log(`${clip.type} from ${from} -- in history, not applied`);
      return;
    }
    try {
      const opened = await this.openFresh(clip, from);
      if (!opened) return;
      const { text } = opened;
      const tag = await dedupeHash(currentKeys(this.keys), text);
      if (!(await this.land(turn, tag, () => this.clipboard.write(text)))) return;
      log(`applied ${text.length} chars from ${from}`);
    } catch (err) {
      log("apply failed:", err instanceof Error ? err.message : err);
    }
  }

  private async applyImage(clip: Clip, from: string, turn: number): Promise<void> {
    try {
      const opened = await this.openFresh(clip, from);
      const meta = opened?.file;
      if (!meta) return;
      if (!this.clipboard.imageTypes?.includes(meta.mime) || meta.size > MAX_CLIPBOARD_IMAGE_BYTES) {
        log(`image from ${from} (${kb(meta.size)}) is in history, not applied`);
        return;
      }
      // Already here: this device copied it, or has applied it before.
      if (imageTag(meta.sha256) === this.lastHandled) {
        this.shown = Math.max(this.shown, turn);
        return;
      }

      const { bytes } = await downloadFile(this.api, this.keys, clip, this.config.userId);
      // Held until the read-back is done: the write's own change event must
      // not be read before the guard knows what the clipboard hands back.
      const landed = await this.land(turn, imageTag(meta.sha256), async () => {
        await this.clipboard.writeImage!({ bytes, mime: meta.mime });
        // What the clipboard hands back may not be these bytes -- Windows
        // re-encodes every image as PNG -- and the poller must recognise
        // that as this image.
        const back = await this.readImage();
        if (back) this.lastHandled = imageTag(await sha256Hex(back.bytes));
      });
      if (!landed) {
        log(`image from ${from} (${kb(meta.size)}) is in history -- something newer was copied while it downloaded`);
        return;
      }
      log(`applied an image (${kb(bytes.length)}) from ${from}`);
    } catch (err) {
      log("image apply failed:", err instanceof Error ? err.message : err);
    }
  }

  /**
   * Save another device's file into the receive folder and put it on the
   * clipboard as a file, so a paste in the file manager pastes it
   * (decisions §37).
   */
  private async applyFile(clip: Clip, from: string, turn: number): Promise<void> {
    try {
      const opened = await this.openFresh(clip, from);
      const meta = opened?.file;
      if (!meta) return;
      const { bytes } = await downloadFile(this.api, this.keys, clip, this.config.userId);
      const path = await saveReceived(this.receive.dir, meta.name, bytes);
      const tag = await filesTag([path]);
      const landed = await this.land(turn, tag, () => {
        this.receivedTag = tag;
        return this.clipboard.writeFilePath!(path);
      });
      if (!landed) {
        log(`saved ${basename(path)} (${kb(bytes.length)}) from ${from} -- something newer is on the clipboard`);
        return;
      }
      log(`saved ${basename(path)} (${kb(bytes.length)}) from ${from} -- on the clipboard to paste`);
    } catch (err) {
      log("file receive failed:", err instanceof Error ? err.message : err);
    }
  }

  /**
   * After a reconnect, apply the newest clip if it arrived while this device
   * was not listening: another device's, recent, newer than anything copied
   * here since, and not already what this clipboard holds. Only the newest --
   * replaying every missed clip would just flicker the clipboard through
   * them, and history holds the rest.
   *
   * Not on first start: a restart (a rebuild, a login) must not replace what
   * the user copied while the agent was down.
   */
  private async catchUp(): Promise<void> {
    // Taken before asking: a clip that arrives meanwhile is at least as new.
    const turn = ++this.turns;
    try {
      const {
        clips: [newest],
      } = await this.api.listClips(1);
      if (!newest || newest.deviceId === this.config.deviceId) return;
      if (Date.now() - newest.createdAt > CATCH_UP_WINDOW_MS) return;
      if (newest.createdAt <= this.localChangedAt) return;
      if (newest.keyEpoch === this.keys.current && newest.contentHash === this.lastHandled) {
        return;
      }
      // (An image already on the clipboard is recognised by applyImage.)
      await this.apply(newest, `${newest.deviceId} (missed while offline)`, turn);
    } catch (err) {
      if (this.isRevocation(err)) return;
      log("catch-up failed:", err instanceof Error ? err.message : err);
    }
  }

  private handleMessage(raw: string): void {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case "revoked":
        this.revoked();
        break;

      case "ready":
        if (this.connectedBefore) void this.catchUp();
        this.connectedBefore = true;
        log(
          msg.connected.length
            ? `connected — also online: ${msg.connected.join(", ")}`
            : "connected — no other devices online",
        );
        break;

      // A bump means another device copied something again; from here it is
      // indistinguishable from a new copy and belongs on the clipboard just
      // the same.
      case "clip.created":
      case "clip.bumped":
        // Defence in depth: the server already excludes the origin device.
        if (msg.origin === this.config.deviceId) break;
        void this.apply(msg.clip, msg.origin);
        break;

      case "vault.rotated":
        void this.refresh();
        break;

      case "device.connected":
        if (this.options.verbose) log(`device online: ${printable(msg.deviceName)}`);
        break;

      case "device.disconnected":
        if (this.options.verbose) log(`device offline: ${printable(msg.deviceName)}`);
        break;

      case "device.revoked":
        log(
          `${printable(msg.deviceName)} was signed out by another of your devices, ${printable(msg.byName)}. ` +
            "If that wasn't you, someone has your passphrase: change it (clipsync passphrase), " +
            "then revoke the devices you don't recognise (clipsync devices)",
        );
        break;

      default:
        break;
    }
  }

  /* ----------------------------- transport ------------------------------ */

  private connect(): void {
    if (this.stopped) return;

    void (async () => {
      try {
        const url = await this.api.syncUrl();
        const ws = new WebSocket(url);
        this.socket = ws;

        ws.addEventListener("open", () => {
          this.reconnectDelay = RECONNECT_MIN_MS;
          if (this.pingTimer) clearInterval(this.pingTimer);
          this.pingTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) ws.send(PING_FRAME);
          }, PING_INTERVAL_MS);
        });

        ws.addEventListener("message", (event) => {
          if (typeof event.data === "string") this.handleMessage(event.data);
        });

        ws.addEventListener("close", (event) => {
          if (this.pingTimer) clearInterval(this.pingTimer);
          if (event.code === REVOKED_CLOSE_CODE) {
            this.revoked();
            return;
          }
          this.scheduleReconnect();
        });

        ws.addEventListener("error", () => {
          // 'close' always follows; reconnect is handled there.
        });
      } catch (err) {
        if (this.isRevocation(err)) return;
        log("sync connect failed:", err instanceof Error ? err.message : err);
        this.scheduleReconnect();
      }
    })();
  }

  /**
   * A 401 means the token no longer resolves, which for a token that worked
   * at startup means this device was revoked. Stops the daemon if so.
   */
  private isRevocation(err: unknown): boolean {
    if (!(err instanceof ApiRequestError) || err.status !== 401) return false;
    this.revoked();
    return true;
  }

  /**
   * The server no longer takes writes from this release. The copy is not
   * retried (it would be refused again every poll); the agent says so once
   * an hour and asks to be updated.
   */
  private isOutdated(err: unknown, tag: string): boolean {
    if (!(err instanceof ApiRequestError) || err.code !== AGENT_OUTDATED_ERROR) return false;
    this.lastHandled = tag;
    if (Date.now() - this.outdatedSaidAt > 60 * 60 * 1000) {
      this.outdatedSaidAt = Date.now();
      log(`${err.message} -- not syncing copies from this device until then`);
      this.options.onOutdated?.();
    }
    return true;
  }

  private revoked(): void {
    if (this.stopped) return;
    log(
      "this device has been revoked -- stopping. Re-enrol with `clipsync link` or `clipsync login`.",
    );
    this.stop();
    this.options.onRevoked?.();
  }

  /**
   * Pick up a re-key: add the new vault key to the ring and write under it
   * from now on. Concurrent triggers (the event, a 409, an unreadable clip)
   * share one fetch.
   */
  private refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        const before = this.ring.current;
        const next = await refreshRing(this.config, this.api, this.deviceKey, this.ring);
        this.config = next.config;
        this.ring = next.ring;
        if (next.ring.current === before) return;

        this.keys = await ringKeysFrom(next.ring, this.config.kdfSalt);
        // Dedupe tags are keyed per epoch, so every hash taken so far is
        // meaningless now. Re-prime the echo guard under the new key rather
        // than let the next poll push the clipboard back as if it were new.
        this.applied++;
        this.candidate = null;
        // Image and file tags are digests, not keyed: they survive a re-key.
        if (this.lastHandled !== null && !isDigestTag(this.lastHandled)) {
          const current = await this.readClipboard();
          this.lastHandled = current
            ? await dedupeHash(currentKeys(this.keys), current)
            : null;
        }
        log(`vault re-keyed -- now writing under epoch ${next.ring.current}`);
      } catch (err) {
        if (this.isRevocation(err)) return;
        if (err instanceof NoSealedKeyError) {
          this.stranded(err.message);
          return;
        }
        log("could not fetch the new vault key:", err instanceof Error ? err.message : err);
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private stranded(message: string): void {
    if (this.stopped) return;
    log(`${message} -- stopping.`);
    this.stop();
    this.options.onStranded?.();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(delay * 2, RECONNECT_MAX_MS);
    if (this.options.verbose) log(`reconnecting in ${delay}ms`);
    setTimeout(() => this.connect(), delay).unref();
  }
}

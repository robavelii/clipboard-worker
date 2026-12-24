/** On-disk agent state: `~/.config/clipsync/config.json`, mode 0600. */

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import type { ApiClient } from "@clipsync/client";
import { registerDeviceKey, refreshVaultRing } from "@clipsync/client/rekey";
import {
  currentKey,
  ringOf,
  withKey,
  type VaultRing,
} from "@clipsync/client/ring";
import { unlockVault } from "@clipsync/client/vault";
import {
  exportDeviceKeypair,
  generateDeviceKeypair,
  importDeviceKeypair,
  type DeviceKeypair,
  type StoredDeviceKeypair,
} from "@clipsync/crypto";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface AgentConfig {
  baseUrl: string;
  userId: string;
  deviceId: string;
  deviceName: string;
  token: string;
  kdfSalt: string;
  /**
   * The current vault key, not the passphrase.
   *
   * Stored so the agent can start unattended. End-to-end encryption defends
   * against a compromise of the *server*; a key in a 0600 file on a machine
   * that already holds the decrypted clipboard adds nothing to the local
   * threat model.
   *
   * Holding the key rather than the passphrase also means a device linked by
   * QR can read the clipboard without ever learning the passphrase, and that
   * changing the passphrase does not require touching this file.
   *
   * Set CLIPSYNC_PASSPHRASE instead to keep nothing on disk; the agent then
   * unwraps the key from the server at startup.
   *
   * Kept equal to the current entry of `vaultKeys`, which older tray builds
   * read.
   */
  vaultKey?: string;
  /** Every vault key this device holds, by epoch. See @clipsync/client/ring. */
  vaultKeys?: Record<string, string>;
  /** The epoch new clips are written under. */
  keyEpoch?: number;
  /**
   * This device's long-term keypair; a re-key seals the new vault key to its
   * public half. Not kept in CLIPSYNC_PASSPHRASE mode, which stores no key
   * material and picks up a re-key through the passphrase instead.
   */
  deviceKey?: StoredDeviceKeypair;
  /**
   * Written by versions that stored the passphrase instead of the vault key.
   * {@link resolveVaultRing} upgrades such a config in place on first run and
   * clears this field, so an agent that is already running keeps working
   * across the upgrade without anyone re-enrolling.
   */
  passphrase?: string;
  /** Save other devices' files and put them on the clipboard (`clipsync receive`). */
  receiveFiles?: boolean;
  /** Where; ~/Downloads/ClipSync when unset. */
  receiveDir?: string;
}

export function configDir(): string {
  const base =
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "clipsync");
}

export function configPath(): string {
  return join(configDir(), "config.json");
}

export async function loadConfig(): Promise<AgentConfig | null> {
  try {
    const raw = await readFile(configPath(), "utf8");
    return JSON.parse(raw) as AgentConfig;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function requireConfig(): Promise<AgentConfig> {
  const cfg = await loadConfig();
  if (!cfg) {
    throw new Error(
      "not configured -- run `clipsync login` or `clipsync pair <code>` first",
    );
  }
  return cfg;
}

/**
 * Replace the whole file: for a device that has just enrolled. Anything that
 * changes a saved config uses {@link updateConfig}.
 *
 * Written beside the old one and moved over it, so a crash or a full disk
 * leaves one or the other whole, never half a file with the only copy of the
 * vault key in it.
 */
export async function saveConfig(config: AgentConfig): Promise<void> {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  // Through a link, for a config kept elsewhere: the link itself stays.
  const path = await realpath(configPath()).catch(() => configPath());
  const next = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const file = await open(next, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(config, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(next, path);
  } catch (err) {
    await rm(next, { force: true });
    throw err;
  }
}

/**
 * Save `change` over what is on disk now, not over the copy this process read
 * earlier: the agent runs for weeks, and `clipsync receive` or a re-key may
 * have written since. Vault keys are only ever added.
 *
 * `config` is that earlier copy. It stands in for a file that can't be read;
 * a file that is gone or another device's (after `logout`, or a new `login`)
 * is left alone. Returns the config as it now stands for this device.
 */
export async function updateConfig(
  config: AgentConfig,
  change: Partial<AgentConfig>,
): Promise<AgentConfig> {
  const saved = await loadConfig().catch((err: unknown) => {
    if (err instanceof SyntaxError) return config;
    throw err;
  });
  if (saved?.deviceId !== config.deviceId) return changed(config, change);
  const next = changed(saved, change);
  await saveConfig(next);
  return next;
}

function changed(config: AgentConfig, change: Partial<AgentConfig>): AgentConfig {
  const next = { ...config, ...change };
  const [held, added] = [storedRing(config), storedRing(next)];
  if (!change.vaultKeys || !held || !added) return next;
  return withRing(next, {
    current: Math.max(held.current, added.current),
    keys: { ...held.keys, ...added.keys },
  });
}

/** Removes the config, and any copy an interrupted save left beside it. */
export async function clearConfig(): Promise<void> {
  const path = await realpath(configPath()).catch(() => configPath());
  const names = await readdir(dirname(path)).catch(() => []);
  const left = names.filter((n) => n.startsWith(`${basename(path)}.`) && n.endsWith(".tmp"));
  await Promise.all(left.map((n) => rm(join(dirname(path), n), { force: true })));
  await rm(configPath(), { force: true });
}

/** What `logout` needs of the tray panel's own device (`tray.json`). */
export interface TrayCredentials {
  baseUrl: string;
  deviceId: string;
  deviceName: string;
  token: string;
}

function trayPath(): string {
  return join(configDir(), "tray.json");
}

export async function loadTrayCredentials(): Promise<TrayCredentials | null> {
  try {
    return JSON.parse(await readFile(trayPath(), "utf8")) as TrayCredentials;
  } catch {
    return null;
  }
}

export async function clearTrayCredentials(): Promise<void> {
  await rm(trayPath(), { force: true });
}

/** The ring stored in this config, or null in CLIPSYNC_PASSPHRASE mode. */
export function storedRing(config: AgentConfig): VaultRing | null {
  if (config.vaultKeys && Object.keys(config.vaultKeys).length) {
    return { current: config.keyEpoch ?? 0, keys: config.vaultKeys };
  }
  if (config.vaultKey) return ringOf(config.vaultKey, config.keyEpoch ?? 0);
  return null;
}

/** How a config holds `ring`, with `vaultKey` kept as the current key. */
export function ringFields(ring: VaultRing): Pick<AgentConfig, "vaultKeys" | "keyEpoch" | "vaultKey"> {
  return { vaultKeys: ring.keys, keyEpoch: ring.current, vaultKey: currentKey(ring) };
}

export function withRing(config: AgentConfig, ring: VaultRing): AgentConfig {
  return { ...config, ...ringFields(ring) };
}

function passphraseFor(config: AgentConfig): string | undefined {
  return process.env.CLIPSYNC_PASSPHRASE ?? config.passphrase;
}

/** The current key only: the passphrase unwraps nothing older. */
async function ringFromPassphrase(
  api: ApiClient,
  passphrase: string,
  userId: string,
): Promise<VaultRing> {
  const vault = await api.vaultKey();
  const { vaultKey } = await unlockVault(api, passphrase, { userId, ...vault });
  return ringOf(vaultKey, vault.keyEpoch);
}

/**
 * The vault keys this device holds.
 *
 * Prefers the stored ring. Falls back to CLIPSYNC_PASSPHRASE, which costs one
 * PBKDF2 at startup and a round trip to fetch the wrapped key. That is also
 * the upgrade path for a config written before the vault key existed: it
 * holds a passphrase, and is rewritten to hold the key instead, once.
 */
export async function resolveVaultRing(
  config: AgentConfig,
  api: ApiClient,
): Promise<VaultRing> {
  const stored = storedRing(config);
  if (stored) return stored;

  const passphrase = passphraseFor(config);
  if (!passphrase) {
    throw new Error(
      "no vault key available -- set CLIPSYNC_PASSPHRASE or re-run `clipsync login`",
    );
  }
  const ring = await ringFromPassphrase(api, passphrase, config.userId);

  if (config.passphrase) {
    await updateConfig(config, { ...ringFields(ring), passphrase: undefined });
  }
  return ring;
}

/**
 * This device's keypair, created and saved on first use, and registered with
 * the Worker every time (it is idempotent, and a Worker older than device
 * keys just ignores it). null in CLIPSYNC_PASSPHRASE mode.
 */
export async function ensureDeviceKey(
  config: AgentConfig,
  api: ApiClient,
): Promise<{ config: AgentConfig; keypair: DeviceKeypair | null }> {
  const ring = storedRing(config);
  if (!ring) return { config, keypair: null };

  let next = config;
  if (!config.deviceKey) {
    // Another command may have made one since `config` was read. The server
    // keeps one per device, so a second would strand whoever held the first.
    const saved = await loadConfig().catch(() => null);
    const made = saved?.deviceId === config.deviceId ? saved.deviceKey : undefined;
    next = await updateConfig(config, {
      deviceKey: made ?? (await exportDeviceKeypair(await generateDeviceKeypair(true))),
    });
  }
  await registerDeviceKey(api, next.deviceKey!.publicKey, { account: config.userId, deviceId: config.deviceId, ring });
  return { config: next, keypair: await importDeviceKeypair(next.deviceKey!) };
}

/**
 * Pick up a re-key this device has not seen yet -- its sealed copy, or in
 * CLIPSYNC_PASSPHRASE mode the passphrase -- saving the ring when it is
 * stored. Throws NoSealedKeyError when the re-key left this device out.
 */
export async function refreshRing(
  config: AgentConfig,
  api: ApiClient,
  keypair: DeviceKeypair | null,
  ring: VaultRing,
): Promise<{ config: AgentConfig; ring: VaultRing }> {
  if (!storedRing(config)) {
    const fresh = await ringFromPassphrase(api, passphraseFor(config) ?? "", config.userId);
    return { config, ring: withKey(ring, fresh.current, currentKey(fresh)) };
  }
  const next = await refreshVaultRing(api, keypair, config.deviceId, ring, config.userId);
  if (next === ring) return { config, ring };
  return { config: await updateConfig(config, ringFields(next)), ring: next };
}

/**
 * The ring as it stands on the server now: registers this device's key and
 * picks up any re-key it missed. For one-shot commands, which have no event
 * stream to hear about a re-key from -- and for anything that hands the
 * current key on, which must not hand on one the vault has moved past.
 */
export async function freshRing(
  config: AgentConfig,
  api: ApiClient,
): Promise<{ config: AgentConfig; ring: VaultRing }> {
  const ring = await resolveVaultRing(config, api);
  // Unwrapped from the passphrase just now: already the newest.
  if (!storedRing(config)) return { config, ring };
  const ensured = await ensureDeviceKey(config, api);
  return refreshRing(ensured.config, api, ensured.keypair, ring);
}

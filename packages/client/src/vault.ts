/**
 * Unlocking, migrating and rotating the vault.
 *
 * Shared by the agent and the web UI so the migration rule -- what the vault
 * key must be for an account that predates wrapping -- exists in exactly one
 * place. Getting it wrong there makes every historical clip unreadable.
 */

import {
  ARGON2ID,
  authHashOf,
  generateVaultKey,
  isSameVaultKey,
  openVault,
  unwrapVaultKey,
  wrapVaultKey,
  type HeldVaultKey,
  type OpenedVault,
  type VaultKey,
} from "@clipsync/crypto";
import type { Credentials } from "@clipsync/protocol";
import { ApiRequestError, type ApiClient } from "./index";
import { currentKey, readClip, ringKeysFrom, type VaultRing } from "./ring";

export interface UnlockedVault {
  vaultKey: VaultKey;
  /** True when this call wrote the wrapped key for the first time. */
  migrated: boolean;
  /**
   * True when the server already holds proof of a *different* passphrase.
   * The account predates passphrase proofs and another device registered one
   * first, so that device, not this passphrase, now controls rotation.
   */
  proofConflict: boolean;
}

/**
 * What the server says about an account's vault: the credentials from
 * enrolling, or the account's id with a fresh `api.vaultKey()`.
 */
export type LockedVault = Pick<Credentials, "userId" | "kdfSalt" | "kdf" | "wrappedVaultKey" | "keyEpoch">;

/**
 * A passphrase as the account takes it now, for an enrolled device. Asks the
 * server which KDF that is: another device may have changed the passphrase,
 * and the KDF with it, since this one enrolled.
 */
export async function openAccount(api: ApiClient, passphrase: string): Promise<OpenedVault> {
  const { kdfSalt, kdf } = await api.vaultKey();
  return openVault(passphrase, kdfSalt, kdf);
}

/**
 * Register this passphrase's proof, for accounts from before proofs existed.
 *
 * Runs on every passphrase unlock: first use wins, so claiming promptly is
 * what closes the window. Best effort -- an older Worker without the route,
 * or a network blip, must not stop anyone reading their clipboard -- except
 * that a conflict is reported, because it means someone else got there first.
 */
async function registerProof(
  api: ApiClient,
  opened: OpenedVault,
): Promise<boolean> {
  try {
    await api.claimVaultAuth(await authHashOf(opened.authProof));
    return false;
  } catch (err) {
    return err instanceof ApiRequestError && err.status === 409;
  }
}

/**
 * Turn a passphrase into the account's vault key, creating or migrating the
 * wrapped form if the server does not have one yet.
 *
 * Three cases:
 *   - already wrapped        unwrap it
 *   - brand-new account      mint a random vault key and wrap it, with the
 *                            passphrase going through Argon2id (decisions §66)
 *   - account predating this the vault key *is* the old PBKDF2 output, so
 *                            every clip already stored stays readable
 */
export async function unlockVault(
  api: ApiClient,
  passphrase: string,
  { userId, kdfSalt, kdf, wrappedVaultKey, keyEpoch }: LockedVault,
  isNewAccount = false,
): Promise<UnlockedVault> {
  const by = wrappedVaultKey || !isNewAccount ? (kdf ?? null) : ARGON2ID;
  const opened = await openVault(passphrase, kdfSalt, by);

  const fromWrapped = async (vault: OpenedVault, wrapped: string, epoch: number): Promise<UnlockedVault> => ({
    vaultKey: await unwrapVaultKey(vault.kek, wrapped, { account: userId, epoch }),
    migrated: false,
    proofConflict: await registerProof(api, vault),
  });

  if (wrappedVaultKey) return fromWrapped(opened, wrappedVaultKey, keyEpoch ?? 0);

  const vaultKey = isNewAccount ? generateVaultKey() : opened.legacyVaultKey;
  try {
    await api.putVaultKey({
      wrappedVaultKey: await wrapVaultKey(opened.kek, vaultKey, { account: userId, epoch: keyEpoch ?? 0 }),
      kdf: by,
      authHash: await authHashOf(opened.authProof),
    });
  } catch (err) {
    // Another device wrapped it between our read and our write. Theirs is
    // the key now; a first write never replaces one.
    if (!(err instanceof ApiRequestError && err.status === 403)) throw err;
    const current = await api.vaultKey();
    if (!current.wrappedVaultKey) throw err;
    const theirs = (current.kdf ?? null) === by ? opened : await openVault(passphrase, kdfSalt, current.kdf);
    return fromWrapped(theirs, current.wrappedVaultKey, current.keyEpoch);
  }
  return { vaultKey, migrated: true, proofConflict: false };
}

/** What a device knows of the vault it is enrolled in. */
export interface VaultContext<K extends HeldVaultKey = VaultKey> {
  /** The account id envelopes are bound to (credentials' userId). */
  account: string;
  kdfSalt: string;
  ring: VaultRing<K>;
}

/**
 * Open the account's vault with its passphrase, and check that what is in it
 * is the key this device holds. A wrong passphrase fails here (DecryptError),
 * before anything is sent.
 */
export async function openHeldVault(
  api: ApiClient,
  { account, kdfSalt, ring }: VaultContext<HeldVaultKey>,
  passphrase: string,
): Promise<{ opened: OpenedVault; vaultKey: VaultKey; keyEpoch: number }> {
  const { wrappedVaultKey, keyEpoch, kdf } = await api.vaultKey();
  if (!wrappedVaultKey) {
    throw new Error("this account has no wrapped vault key yet -- unlock it once first");
  }
  if (keyEpoch !== ring.current) {
    throw new Error(
      `this device is on epoch ${ring.current} but the vault is at ${keyEpoch} -- ` +
        "it has missed a re-key; restart it to pick the key up first",
    );
  }
  const opened = await openVault(passphrase, kdfSalt, kdf);
  const vaultKey = await unwrapVaultKey(opened.kek, wrappedVaultKey, { account, epoch: keyEpoch });
  if (!(await isSameVaultKey(currentKey(ring), vaultKey))) {
    throw new Error("the passphrase opens a different vault key than this device holds");
  }
  return { opened, vaultKey, keyEpoch };
}

/**
 * The current vault key itself, from a device that holds it locked: to hand
 * it to a device being added (decisions §20). Not to be kept.
 */
export async function vaultKeyWithPassphrase(
  api: ApiClient,
  context: VaultContext<HeldVaultKey>,
  passphrase: string,
): Promise<VaultKey> {
  return (await openHeldVault(api, context, passphrase)).vaultKey;
}

/**
 * Change the passphrase.
 *
 * Re-wraps the vault key and touches nothing else, so no clip is re-encrypted
 * and no other device needs to do anything -- they all hold the vault key
 * already. The new passphrase goes through Argon2id, whatever the current one
 * does (decisions §66).
 *
 * Needs the current passphrase: the server replaces the wrapped key only with
 * its proof, so a device that holds the vault key but was never told the
 * passphrase cannot change it. A wrong current passphrase fails here, before
 * anything is sent, and so does a key that is not the one this device holds.
 */
export async function changePassphrase(
  api: ApiClient,
  context: VaultContext<HeldVaultKey>,
  currentPassphrase: string,
  newPassphrase: string,
): Promise<void> {
  const { opened: current, vaultKey, keyEpoch } = await openHeldVault(api, context, currentPassphrase);

  if (await registerProof(api, current)) {
    throw new Error(
      "another device registered a different passphrase for this account -- " +
        "it controls passphrase changes until the vault is re-keyed",
    );
  }

  const next = await openVault(newPassphrase, context.kdfSalt, ARGON2ID);
  await api.putVaultKey({
    wrappedVaultKey: await wrapVaultKey(next.kek, vaultKey, { account: context.account, epoch: keyEpoch }),
    kdf: ARGON2ID,
    authHash: await authHashOf(next.authProof),
    authProof: current.authProof,
    keyEpoch,
  });
}

/**
 * Reset a forgotten passphrase as the server's operator, from a device of
 * the account (decisions §50): the admin secret and this device's token
 * together. The device wraps the vault key it already holds under the new
 * passphrase, so no clip is re-encrypted and every other device keeps
 * working.
 *
 * Before anything is sent, it proves the key is the account's: a clip
 * under the current epoch must open with it. A device holding the wrong key
 * would otherwise lock the account to a key its clips don't use.
 */
export async function resetPassphraseAsAdmin(
  api: ApiClient,
  opts: { adminSecret: string; account: string; kdfSalt: string; ring: VaultRing; newPassphrase: string },
): Promise<void> {
  // Not vaultKey(): a server that lost its at-rest key can't answer that, and
  // this reset is the way back (decisions §64).
  const { epoch: keyEpoch } = await api.sealedVaultKey();
  if (keyEpoch !== opts.ring.current) {
    throw new Error(
      `this device is on epoch ${opts.ring.current} but the vault is at ${keyEpoch} -- restart it to pick up the current key first`,
    );
  }
  const keys = await ringKeysFrom(opts.ring, opts.kdfSalt);
  const { clips } = await api.listClips(20);
  const sample = clips.find((c) => (c.keyEpoch ?? 0) === keyEpoch);
  if (sample) {
    try {
      await readClip(keys, sample, opts.account);
    } catch {
      throw new Error("this device's key does not open the account's clips -- nothing was changed");
    }
  }
  const next = await openVault(opts.newPassphrase, opts.kdfSalt, ARGON2ID);
  await api.adminPassphraseReset({
    adminSecret: opts.adminSecret,
    wrappedVaultKey: await wrapVaultKey(next.kek, currentKey(opts.ring), { account: opts.account, epoch: keyEpoch }),
    kdf: ARGON2ID,
    authHash: await authHashOf(next.authProof),
    keyEpoch,
  });
}

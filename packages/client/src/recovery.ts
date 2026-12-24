/**
 * The recovery key (decisions §48), as every surface uses it: the CLI, the
 * web UI and the tray call these rather than the routes.
 *
 * Making one needs the passphrase: the server takes it only with the
 * passphrase's proof, and the passphrase is also checked here, locally,
 * against the vault key this device holds, so a recovery key is never made
 * for a key the passphrase doesn't open.
 *
 * Recovering needs only the address and the recovery key. It opens the
 * vault key, wraps it under a new passphrase and enrols this device. The
 * vault key is unchanged, so every other device keeps working and every
 * clip stays readable.
 */

import {
  ARGON2ID,
  authHashOf,
  createRecovery,
  generateRecoveryKey,
  isSameVaultKey,
  openRecovery,
  openVault,
  recoveryProofOf,
  unwrapVaultKey,
  vouchForKey,
  wrapVaultKey,
  type HeldVaultKey,
  type VaultKey,
  type VouchedKey,
} from "@clipsync/crypto";
import type { Credentials, Platform } from "@clipsync/protocol";
import { ApiClient, ApiRequestError } from "./index";
import { openAccount } from "./vault";

/**
 * Make a recovery key for the account `api`'s device is in, replacing any it
 * had. Returns it, to show the owner once: it is not stored anywhere.
 */
export async function setUpRecovery(
  api: ApiClient,
  opts: { account: string; passphrase: string; kdfSalt: string; vaultKey: HeldVaultKey },
): Promise<string> {
  const { wrappedVaultKey, keyEpoch, kdf } = await api.vaultKey();
  if (!wrappedVaultKey) throw new Error("this account has no wrapped vault key yet -- unlock it once first");
  const opened = await openVault(opts.passphrase, opts.kdfSalt, kdf);
  // A wrong passphrase fails here (DecryptError), before anything is sent.
  const vaultKey = await unwrapVaultKey(opened.kek, wrappedVaultKey, { account: opts.account, epoch: keyEpoch });
  if (!(await isSameVaultKey(opts.vaultKey, vaultKey))) {
    throw new Error("the passphrase opens a different vault key than this device holds -- restart it to pick up a re-key first");
  }
  const recoveryKey = await generateRecoveryKey();
  const material = await createRecovery(recoveryKey, opts.account, vaultKey, keyEpoch);
  const voucher = await vouchForKey(vaultKey, recoveryKeyOf(opts.account, keyEpoch, material.publicKey));
  await api.setRecovery({ authProof: opened.authProof, ...material, voucher });
  return recoveryKey;
}

/** Remove the account's recovery key, confirmed by its passphrase. */
export async function removeRecoveryKey(api: ApiClient, passphrase: string): Promise<void> {
  const { authProof } = await openAccount(api, passphrase);
  await api.removeRecovery(authProof);
}

/** An account's recovery key, as its voucher names it. */
export function recoveryKeyOf(account: string, epoch: number, publicKey: string): VouchedKey {
  return { kind: "recovery", account, id: "", epoch, publicKey };
}

/**
 * The recovery key's public key and its voucher, for a re-key to seal the new
 * vault key to; null when the account has none (or the server predates
 * recovery keys).
 */
export async function recoveryPublicKey(
  api: ApiClient,
): Promise<{ publicKey: string; voucher: string | null } | null> {
  try {
    const { publicKey, voucher } = await api.recoveryStatus();
    return publicKey ? { publicKey, voucher: voucher ?? null } : null;
  } catch (err) {
    if (err instanceof ApiRequestError && err.status === 404) return null;
    throw err;
  }
}

export interface Recovered {
  credentials: Credentials;
  vaultKey: VaultKey;
}

/** Reset the passphrase of the account at `email` with its recovery key, and enrol this device. */
export async function recoverAccount(opts: {
  baseUrl: string;
  email: string;
  recoveryKey: string;
  newPassphrase: string;
  deviceName: string;
  platform: Platform;
  /** Sign every other device out: the lost ones. */
  revokeOtherDevices?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<Recovered> {
  const api = new ApiClient(opts.baseUrl, undefined, opts.fetchImpl);
  // A mistyped key fails here, on its checksum, before anything is sent.
  const recoveryProof = await recoveryProofOf(opts.recoveryKey);
  const found = await api.recoveryOpen({ email: opts.email, recoveryProof });
  const vaultKey = await openRecovery(opts.recoveryKey, found.userId, found);

  const next = await openVault(opts.newPassphrase, found.kdfSalt, ARGON2ID);
  const credentials = await api.recoveryReset({
    email: opts.email,
    recoveryProof,
    wrappedVaultKey: await wrapVaultKey(next.kek, vaultKey, { account: found.userId, epoch: found.keyEpoch }),
    kdf: ARGON2ID,
    authHash: await authHashOf(next.authProof),
    keyEpoch: found.keyEpoch,
    deviceName: opts.deviceName,
    platform: opts.platform,
    revokeOtherDevices: opts.revokeOtherDevices ?? false,
  });
  return { credentials, vaultKey };
}

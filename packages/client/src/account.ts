/**
 * Accounts beyond the first (decisions §45), the same flow on every surface:
 * the CLI, the web UI and the tray call these rather than the routes.
 *
 * Signup makes the account and this device, then creates the vault exactly
 * as bootstrap's first device does: a random vault key, wrapped under the
 * passphrase, never sent in the clear. Sign-in proves the passphrase to an
 * existing account (its `authProof`, never the passphrase) and unlocks the
 * vault key the server returns with the new device's credentials.
 */

import type { Credentials, Platform } from "@clipsync/protocol";
import { openVault, type VaultKey } from "@clipsync/crypto";
import { ApiClient, ApiRequestError } from "./index";
import { setUpRecovery } from "./recovery";
import { unlockVault } from "./vault";

export interface Enrolled {
  credentials: Credentials;
  vaultKey: VaultKey;
  /** As from unlockVault: the account already proves a different passphrase. */
  proofConflict: boolean;
}

interface Common {
  baseUrl: string;
  email: string;
  passphrase: string;
  deviceName: string;
  platform: Platform;
  fetchImpl?: typeof fetch;
}

/**
 * Delete the account `api`'s device belongs to, confirmed by its passphrase:
 * the proof goes to the server, never the passphrase.
 */
export async function deleteAccountWithPassphrase(api: ApiClient, passphrase: string, kdfSalt: string): Promise<void> {
  const { authProof } = await openVault(passphrase, kdfSalt);
  await api.deleteAccount({ authProof });
}

/** Sign another of the account's devices out, confirmed by the passphrase (decisions §65). */
export async function revokeWithPassphrase(api: ApiClient, deviceId: string, passphrase: string, kdfSalt: string): Promise<void> {
  const { authProof } = await openVault(passphrase, kdfSalt);
  await api.revokeDevice(deviceId, authProof);
}

/**
 * Give the account `api`'s device belongs to the address `email`, with the
 * code mailed to it and the passphrase (decisions §47): the proof goes to
 * the server, never the passphrase.
 */
export async function setAccountEmail(
  api: ApiClient,
  opts: { email: string; code: string; passphrase: string; kdfSalt: string },
): Promise<string> {
  const { authProof } = await openVault(opts.passphrase, opts.kdfSalt);
  return (await api.setEmail({ email: opts.email, code: opts.code, authProof })).email;
}

/** Ask the server to mail a signup code to `email`. */
export function requestSignupCode(baseUrl: string, email: string, fetchImpl?: typeof fetch): Promise<unknown> {
  return new ApiClient(baseUrl, undefined, fetchImpl).signupEmail(email);
}

/**
 * Make an account with a mailed `code` or an admin's `invite`, and this
 * device in it. Also makes its recovery key (decisions §48), returned to be
 * shown once: null only against a server that predates recovery keys.
 */
export async function signUp(opts: Common & { code?: string; invite?: string }): Promise<Enrolled & { recoveryKey: string | null }> {
  const credentials = await new ApiClient(opts.baseUrl, undefined, opts.fetchImpl).signup({
    email: opts.email,
    code: opts.code,
    invite: opts.invite,
    deviceName: opts.deviceName,
    platform: opts.platform,
  });
  const api = new ApiClient(opts.baseUrl, credentials.token, opts.fetchImpl);
  // A new account: a fresh random vault key. Without `true`, unlockVault
  // would take a missing key for a legacy account's.
  const { vaultKey, proofConflict } = await unlockVault(api, opts.passphrase, { ...credentials, wrappedVaultKey: null }, true);
  let recoveryKey: string | null = null;
  try {
    recoveryKey = await setUpRecovery(api, {
      account: credentials.userId,
      passphrase: opts.passphrase,
      kdfSalt: credentials.kdfSalt,
      vaultKey,
    });
  } catch (err) {
    if (!(err instanceof ApiRequestError && err.status === 404)) throw err;
  }
  return { credentials, vaultKey, proofConflict, recoveryKey };
}

/** Enrol this device into the account at `email`, given its passphrase. */
export async function signIn(opts: Common): Promise<Enrolled> {
  const anonymous = new ApiClient(opts.baseUrl, undefined, opts.fetchImpl);
  const { kdfSalt } = await anonymous.signinSalt(opts.email);
  const { authProof } = await openVault(opts.passphrase, kdfSalt);
  const credentials = await anonymous.signin({
    email: opts.email,
    authProof,
    deviceName: opts.deviceName,
    platform: opts.platform,
  });
  const api = new ApiClient(opts.baseUrl, credentials.token, opts.fetchImpl);
  try {
    const { vaultKey, proofConflict } = await unlockVault(api, opts.passphrase, credentials);
    return { credentials, vaultKey, proofConflict };
  } catch (err) {
    // The proof matched, so this should not happen; leave no device behind if it does.
    await api.revokeSelf().catch(() => undefined);
    throw err;
  }
}

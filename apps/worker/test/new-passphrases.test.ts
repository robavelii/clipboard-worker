/** Every passphrase that is chosen now goes through Argon2id (decisions §66). */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ARGON2ID, authHashOf, generateVaultKey, openVault, wrapVaultKey } from "@clipsync/crypto";
import { ApiClient } from "@clipsync/client";
import { signIn, signUp } from "@clipsync/client/account";
import { recoverAccount, setUpRecovery } from "@clipsync/client/recovery";
import { ringOf } from "@clipsync/client/ring";
import { changePassphrase, resetPassphraseAsAdmin, unlockVault } from "@clipsync/client/vault";
import type { MintSignupInviteResponse, SigninSaltResponse } from "@clipsync/protocol";
import { ADMIN_SECRET, api, bootstrap } from "./helpers";

const baseUrl = "https://clip.test";
const fetchImpl = ((input: RequestInfo, init?: RequestInit) => SELF.fetch(input, init)) as typeof fetch;
const newPass = () => `chosen now ${crypto.randomUUID()}`;
const device = { deviceName: "phone", platform: "other" } as const;

/** An account whose passphrase was chosen before, and goes through PBKDF2. */
async function older() {
  const owner = await bootstrap("owner");
  const email = `${crypto.randomUUID()}@example.org`;
  await env.DB.prepare("UPDATE users SET email = ? WHERE id = ?").bind(email, owner.userId).run();
  const client = new ApiClient(baseUrl, owner.token, fetchImpl);
  const pass = newPass();
  const vaultKey = generateVaultKey();
  const opened = await openVault(pass, owner.kdfSalt);
  await client.putVaultKey({
    wrappedVaultKey: await wrapVaultKey(opened.kek, vaultKey, { account: owner.userId, epoch: 0 }),
    authHash: await authHashOf(opened.authProof),
  });
  const context = { account: owner.userId, kdfSalt: owner.kdfSalt, ring: ringOf(vaultKey, 0) };
  const opensWith = async (passphrase: string) =>
    (await signIn({ baseUrl, email, passphrase, ...device, fetchImpl })).vaultKey === vaultKey;
  return { owner, email, client, pass, vaultKey, context, opensWith };
}

describe("Argon2id is what a passphrase goes through", () => {
  it("in a new account", async () => {
    const owner = await bootstrap("owner");
    const client = new ApiClient(baseUrl, owner.token, fetchImpl);
    const pass = newPass();
    const { vaultKey } = await unlockVault(client, pass, owner, true);
    const stored = await client.vaultKey();
    expect(stored.kdf).toBe(ARGON2ID);
    expect((await unlockVault(client, pass, { ...owner, ...stored })).vaultKey).toBe(vaultKey);
  });

  it("in an account made by signing up, whose passphrase then signs in", async () => {
    const res = await api("/api/signup/invites", { method: "POST", body: { adminSecret: ADMIN_SECRET } });
    const { code } = (await res.json()) as MintSignupInviteResponse;
    const [email, passphrase] = [`${crypto.randomUUID()}@example.org`, newPass()];
    const made = await signUp({ baseUrl, email, passphrase, invite: code, ...device, fetchImpl });
    const signedIn = await signIn({ baseUrl, email, passphrase, ...device, fetchImpl });
    expect(signedIn.credentials.kdf).toBe(ARGON2ID);
    expect(signedIn.vaultKey).toBe(made.vaultKey);
  });

  it("once it is changed", async () => {
    const { client, pass, context, opensWith } = await older();
    expect((await client.vaultKey()).kdf).toBeNull();
    expect(await opensWith(pass)).toBe(true);
    const next = newPass();
    await changePassphrase(client, context, pass, next);
    expect((await client.vaultKey()).kdf).toBe(ARGON2ID);
    expect(await opensWith(next)).toBe(true);
  });

  it("once it is reset with the recovery key", async () => {
    const { owner, email, client, pass, vaultKey, opensWith } = await older();
    const recoveryKey = await setUpRecovery(client, { account: owner.userId, passphrase: pass, kdfSalt: owner.kdfSalt, vaultKey });
    const next = newPass();
    const { credentials } = await recoverAccount({ baseUrl, email, recoveryKey, newPassphrase: next, ...device, fetchImpl });
    expect(credentials.kdf).toBe(ARGON2ID);
    expect(await opensWith(next)).toBe(true);
  });

  it("once the operator resets it", async () => {
    const { client, context, opensWith } = await older();
    const next = newPass();
    await resetPassphraseAsAdmin(client, { adminSecret: ADMIN_SECRET, ...context, newPassphrase: next });
    expect((await client.vaultKey()).kdf).toBe(ARGON2ID);
    expect(await opensWith(next)).toBe(true);
  });
});

describe("what sign-in says about an address with no account", () => {
  const nobody = Array.from({ length: 24 }, (_, i) => `nobody-${i}@example.org`);
  const ask = async (email: string) =>
    ((await (await api("/api/signin/salt", { method: "POST", body: { email } })).json()) as SigninSaltResponse).kdf;
  const askAll = () => Promise.all(nobody.map(ask));
  /** One account for each KDF named. */
  const accounts = (kdfs: (string | null)[]) =>
    env.DB.batch([
      env.DB.prepare("DELETE FROM users"),
      ...kdfs.map((kdf, i) =>
        env.DB.prepare("INSERT INTO users (id, kdf_salt, created_at, email, kdf) VALUES (?, 'salt', 0, ?, ?)").bind(`usr_${i}`, `somebody-${i}@example.org`, kdf),
      ),
    ]);

  it("is what every account says, when they all say the same", async () => {
    await accounts([null, null]);
    expect(new Set(await askAll())).toEqual(new Set([null]));
    await accounts([ARGON2ID, ARGON2ID]);
    expect(new Set(await askAll())).toEqual(new Set([ARGON2ID]));
  });

  it("is shared out as it is among the accounts, and stays put", async () => {
    await accounts([null, ARGON2ID]);
    const half = await askAll();
    const moved = half.filter((kdf) => kdf === ARGON2ID).length;
    expect(moved).toBeGreaterThan(5);
    expect(moved).toBeLessThan(19);
    expect(await askAll()).toEqual(half);
    // As accounts move over, so do these, and none moves back.
    await accounts([null, ARGON2ID, ARGON2ID, ARGON2ID]);
    const most = await askAll();
    expect(most.filter((kdf) => kdf === ARGON2ID).length).toBeGreaterThan(moved);
    expect(half.every((kdf, i) => kdf === null || most[i] === ARGON2ID)).toBe(true);
  });
});

/**
 * What the database holds of a passphrase (decisions §64). The whole suite
 * runs with AT_REST_KEY set (vitest.config.ts); these tests read the rows
 * themselves, and run the app without the key, or with another one.
 */

import { createExecutionContext, env as testEnv } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { authHashOf, generateVaultKey, openVault, toBase64Url, wrapVaultKey } from "@clipsync/crypto";
import { ApiClient } from "@clipsync/client";
import { signIn, signUp } from "@clipsync/client/account";
import { recoverAccount } from "@clipsync/client/recovery";
import { rekeyVault } from "@clipsync/client/rekey";
import { ringOf } from "@clipsync/client/ring";
import { changePassphrase, resetPassphraseAsAdmin } from "@clipsync/client/vault";
import type { MintSignupInviteResponse } from "@clipsync/protocol";
import { app } from "../src/app";
import { protectStored } from "../src/at-rest";
import { purgeExpired } from "../src/purge";
import { ADMIN_SECRET, api, bootstrap } from "./helpers";

// Each sign-up and sign-in derives keys from a passphrase, which is slow on purpose.
vi.setConfig({ testTimeout: 20_000 });

const BASE = "https://clip.test";
const PROTECTED_KEY = /^s1\./;
const PROTECTED_PROOF = /^p1\./;
const newSecret = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
const passphrase = () => `at rest test ${crypto.randomUUID()}`;

/** The app as a server with this at-rest key would run it; undefined for one without. */
const envWith = (key: string | undefined): Env => ({ ...testEnv, ...env, MAILER: null, AT_REST_KEY: key }) as Env;
const fetchWith =
  (key: string | undefined): typeof fetch =>
  async (input, init) =>
    app.fetch(new Request(input as Request | string, init), envWith(key), createExecutionContext());
const same = fetchWith(env.AT_REST_KEY);

interface Stored {
  wrapped_vault_key: string | null;
  auth_hash: string | null;
}
const stored = async (userId: string) =>
  (await env.DB.prepare("SELECT wrapped_vault_key, auth_hash FROM users WHERE id = ?").bind(userId).first<Stored>())!;

async function newAccount(fetchImpl = same) {
  const res = await api("/api/signup/invites", { method: "POST", body: { adminSecret: ADMIN_SECRET } });
  const { code: invite } = (await res.json()) as MintSignupInviteResponse;
  const email = `rest-${crypto.randomUUID().slice(0, 8)}@example.org`;
  const pass = passphrase();
  const enrolled = await signUp({ baseUrl: BASE, email, invite, passphrase: pass, deviceName: "laptop", platform: "linux", fetchImpl });
  const { userId, kdfSalt, token } = enrolled.credentials;
  return { email, pass, userId, kdfSalt, token, vaultKey: enrolled.vaultKey, recoveryKey: enrolled.recoveryKey!, client: new ApiClient(BASE, token, fetchImpl) };
}
type Account = Awaited<ReturnType<typeof newAccount>>;

const signInWith = (email: string, pass: string, fetchImpl = same) =>
  signIn({ baseUrl: BASE, email, passphrase: pass, deviceName: "phone", platform: "other", fetchImpl });

const deviceCount = async (userId: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE user_id = ?").bind(userId).first<{ n: number }>())!.n;

describe("the wrapped key and the proof's hash, as stored", () => {
  const writes: [string, (account: Account, next: string) => Promise<unknown>][] = [
    ["a new account", async () => undefined],
    ["a changed passphrase", ({ client, userId, kdfSalt, vaultKey, pass }, next) => changePassphrase(client, { account: userId, kdfSalt, ring: ringOf(vaultKey, 0) }, pass, next)],
    [
      "a reset by the operator",
      ({ client, userId, kdfSalt, vaultKey }, next) =>
        resetPassphraseAsAdmin(client, { adminSecret: ADMIN_SECRET, account: userId, kdfSalt, ring: ringOf(vaultKey, 0), newPassphrase: next }),
    ],
    [
      "a recovery",
      ({ email, recoveryKey }, next) =>
        recoverAccount({ baseUrl: BASE, email, recoveryKey, newPassphrase: next, deviceName: "phone", platform: "other", fetchImpl: same }),
    ],
  ];

  it.each(writes)("are both protected after %s, which still signs in", async (label, write) => {
    const account = await newAccount();
    const next = label === "a new account" ? account.pass : passphrase();
    await write(account, next);

    const { authProof } = await openVault(next, account.kdfSalt);
    const row = await stored(account.userId);
    expect(row.wrapped_vault_key).toMatch(PROTECTED_KEY);
    expect(row.auth_hash).toMatch(PROTECTED_PROOF);
    expect(row.auth_hash).not.toContain(await authHashOf(authProof));
    expect((await signInWith(account.email, next)).vaultKey).toBe(account.vaultKey);
  });

  it("are both protected after a re-key", async () => {
    const { client, userId, kdfSalt, vaultKey, pass, email } = await newAccount();
    const { ring } = await rekeyVault(client, { account: userId, kdfSalt, ring: ringOf(vaultKey, 0) }, pass, {
      devices: [],
      onRotated: async () => undefined,
    });
    const row = await stored(userId);
    expect(row.wrapped_vault_key).toMatch(PROTECTED_KEY);
    expect(row.auth_hash).toMatch(PROTECTED_PROOF);
    expect((await signInWith(email, pass)).vaultKey).not.toBe(vaultKey);
    expect(ring.current).toBe(1);
  });

  it("protects a proof registered later, and knows it again", async () => {
    const { token, userId } = await bootstrap();
    await env.DB.prepare("UPDATE users SET wrapped_vault_key = 'k1.x.y', auth_hash = NULL WHERE id = ?").bind(userId).run();
    const claim = async (authHash: string) => (await api("/api/vault/auth", { method: "POST", token, body: { authHash } })).status;
    const mine = await authHashOf(newSecret());
    expect(await claim(mine)).toBe(200);
    expect((await stored(userId)).auth_hash).toMatch(PROTECTED_PROOF);
    expect(await claim(mine)).toBe(200);
    expect(await claim(await authHashOf(newSecret()))).toBe(409);
  });

  it("are of no use in another account's row", async () => {
    const a = await newAccount();
    const b = await newAccount();
    const { wrapped_vault_key, auth_hash } = await stored(a.userId);
    await env.DB.prepare("UPDATE users SET auth_hash = ? WHERE id = ?").bind(auth_hash, b.userId).run();
    await expect(signInWith(b.email, a.pass)).rejects.toMatchObject({ status: 403 });
    await env.DB.prepare("UPDATE users SET wrapped_vault_key = ? WHERE id = ?").bind(wrapped_vault_key, b.userId).run();
    await expect(b.client.vaultKey()).rejects.toMatchObject({ status: 503 });
  });
});

describe("rows from before the key was set", () => {
  it("keep working, and the hourly purge protects them", async () => {
    const { email, pass, userId, vaultKey } = await newAccount(fetchWith(undefined));
    expect((await stored(userId)).wrapped_vault_key).toMatch(/^k[12]\./);

    expect((await signInWith(email, pass)).vaultKey).toBe(vaultKey);
    expect((await purgeExpired(env, Date.now())).protectedAccounts).toBeGreaterThan(0);

    const row = await stored(userId);
    expect(row.wrapped_vault_key).toMatch(PROTECTED_KEY);
    expect(row.auth_hash).toMatch(PROTECTED_PROOF);
    expect((await signInWith(email, pass)).vaultKey).toBe(vaultKey);
    expect((await purgeExpired(env, Date.now())).protectedAccounts).toBe(0);
  });

  it("take a new passphrase before the purge has reached them", async () => {
    const { email, pass, userId, kdfSalt, vaultKey, token } = await newAccount(fetchWith(undefined));
    const next = passphrase();
    await changePassphrase(new ApiClient(BASE, token, same), { account: userId, kdfSalt, ring: ringOf(vaultKey, 0) }, pass, next);
    expect((await stored(userId)).auth_hash).toMatch(PROTECTED_PROOF);
    await signInWith(email, next);
  });

  it("are left alone if the passphrase changes while they are being protected", async () => {
    const { userId, kdfSalt } = await newAccount(fetchWith(undefined));
    const { kek, authProof } = await openVault(passphrase(), kdfSalt);
    const newer = [await wrapVaultKey(kek, generateVaultKey(), { account: userId, epoch: 0 }), await authHashOf(authProof)] as const;
    // A change that lands between the read and the write.
    const DB = {
      prepare: (sql: string) => ({
        bind: (...values: unknown[]) => ({
          all: () => env.DB.prepare(sql).bind(...values).all(),
          run: async () => {
            await env.DB.prepare("UPDATE users SET wrapped_vault_key = ?, auth_hash = ? WHERE id = ?").bind(...newer, userId).run();
            return env.DB.prepare(sql).bind(...values).run();
          },
        }),
      }),
    };
    await protectStored({ ...env, DB } as unknown as Env);
    expect(await stored(userId)).toEqual({ wrapped_vault_key: newer[0], auth_hash: newer[1] });
  });
});

describe("a server without the key it stored them with", () => {
  it.each([
    ["is missing", undefined],
    ["was changed", newSecret()],
  ])("says so when the key %s, and enrols nothing", async (_label, key) => {
    const { email, pass, userId, token } = await newAccount();
    const before = await deviceCount(userId);
    await expect(signInWith(email, pass, fetchWith(key))).rejects.toMatchObject({ status: 503, message: expect.stringContaining("AT_REST_KEY") });
    expect(await deviceCount(userId)).toBe(before);
    await expect(new ApiClient(BASE, token, fetchWith(key)).vaultKey()).rejects.toMatchObject({ status: 503 });
  });

  it("lets the operator reset the passphrase from a device", async () => {
    const { email, userId, kdfSalt, vaultKey, token } = await newAccount();
    const other = fetchWith(newSecret());
    const next = passphrase();
    await resetPassphraseAsAdmin(new ApiClient(BASE, token, other), {
      adminSecret: ADMIN_SECRET,
      account: userId,
      kdfSalt,
      ring: ringOf(vaultKey, 0),
      newPassphrase: next,
    });
    expect((await signInWith(email, next, other)).vaultKey).toBe(vaultKey);
  });

  it("lets the owner reset it with the recovery key", async () => {
    const { email, recoveryKey, vaultKey } = await newAccount();
    const other = fetchWith(newSecret());
    const next = passphrase();
    await recoverAccount({ baseUrl: BASE, email, recoveryKey, newPassphrase: next, deviceName: "phone", platform: "other", fetchImpl: other });
    expect((await signInWith(email, next, other)).vaultKey).toBe(vaultKey);
  });

  it("refuses a key too short to be random", async () => {
    const { email, pass } = await newAccount();
    await expect(signInWith(email, pass, fetchWith("short"))).rejects.toMatchObject({ status: 503, message: expect.stringContaining("32") });
  });
});

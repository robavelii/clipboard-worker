/** The server keeps which KDF an account's passphrase goes through (decisions §66). */

import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { ARGON2ID, authHashOf, toBase64Url } from "@clipsync/crypto";
import type { AccountExport, Credentials, SigninSaltResponse, VaultKeyResponse, WhoAmI } from "@clipsync/protocol";
import { ADMIN_SECRET, api, bootstrap } from "./helpers";

const newProof = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
const WRAPPED = "k1.aXY.Y3Q";
const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T;

it("is stored with the key it wraps, and given to every device that opens it", async () => {
  const owner = await bootstrap("owner");
  const read = async () => (await json<VaultKeyResponse>(api("/api/vault/key", { token: owner.token }))).kdf;
  const put = (body: object) => api("/api/vault/key", { method: "PUT", token: owner.token, body: { wrappedVaultKey: WRAPPED, ...body } });
  expect(await read()).toBeNull();

  const first = newProof();
  expect((await put({ authHash: await authHashOf(first), kdf: ARGON2ID })).status).toBe(200);
  expect(await read()).toBe(ARGON2ID);

  const email = "kdf@example.org";
  await env.DB.prepare("UPDATE users SET email = ? WHERE id = ?").bind(email, owner.userId).run();
  expect((await json<SigninSaltResponse>(api("/api/signin/salt", { method: "POST", body: { email } }))).kdf).toBe(ARGON2ID);
  const signedIn = await json<Credentials>(api("/api/signin", { method: "POST", body: { email, authProof: first, deviceName: "new", platform: "linux" } }));
  expect(signedIn.kdf).toBe(ARGON2ID);
  expect((await json<WhoAmI>(api("/api/auth/me", { token: owner.token }))).kdf).toBe(ARGON2ID);
  expect((await json<AccountExport>(api("/api/account/export", { token: owner.token }))).account.kdf).toBe(ARGON2ID);
  expect((await bootstrap("second")).kdf).toBe(ARGON2ID);

  // One it can't name would lock the account: nothing could derive it.
  const second = newProof();
  for (const kdf of ["argon2id-v9", "", 7]) {
    expect((await put({ authHash: await authHashOf(second), authProof: first, kdf })).status).toBe(400);
  }
  expect(await read()).toBe(ARGON2ID);

  // A wrong proof changes neither.
  expect((await put({ authHash: await authHashOf(second), authProof: newProof() })).status).toBe(403);
  expect(await read()).toBe(ARGON2ID);

  // A client from before this sends none, having wrapped the key with PBKDF2.
  expect((await put({ authHash: await authHashOf(second), authProof: first })).status).toBe(200);
  expect(await read()).toBeNull();

  const reset = async (kdf?: string) =>
    api("/api/account/passphrase-reset", {
      method: "POST", token: owner.token,
      body: { adminSecret: ADMIN_SECRET, wrappedVaultKey: WRAPPED, authHash: await authHashOf(newProof()), keyEpoch: 0, kdf },
    });
  expect((await reset(ARGON2ID)).status).toBe(200);
  expect(await read()).toBe(ARGON2ID);
  expect((await reset("nope")).status).toBe(400);
  expect((await reset()).status).toBe(200);
  expect(await read()).toBeNull();
});

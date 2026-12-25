import { describe, expect, it } from "vitest";
import {
  DecryptError,
  authHashOf,
  fromBase64Url,
  toBase64Url,
  decryptText,
  deriveKeys,
  encryptText,
  generateVaultKey,
  openVault,
  randomSalt,
  unwrapVaultKey,
  vaultKeysFrom,
  wrapVaultKey,
} from "../src/index";

const SALT = "Zm9vYmFyYmF6cXV4MTIzNA";
const PASSPHRASE = "correct horse battery staple";
const AT = { account: "usr_1", epoch: 0 };

const opened = await openVault(PASSPHRASE, SALT);

describe("vault key wrapping", () => {
  it("round-trips a vault key through the passphrase", async () => {
    const vaultKey = generateVaultKey();
    const wrapped = await wrapVaultKey(opened.kek, vaultKey, AT);
    expect(await unwrapVaultKey(opened.kek, wrapped, AT)).toBe(vaultKey);
  });

  it("never exposes the vault key in the wrapped blob", async () => {
    const vaultKey = generateVaultKey();
    const wrapped = await wrapVaultKey(opened.kek, vaultKey, AT);
    expect(wrapped).not.toContain(vaultKey);
    expect(wrapped.startsWith("k2.")).toBe(true);
  });

  it("refuses to unwrap under the wrong passphrase", async () => {
    const wrapped = await wrapVaultKey(opened.kek, generateVaultKey(), AT);
    const wrong = await openVault("not the passphrase", SALT);
    await expect(unwrapVaultKey(wrong.kek, wrapped, AT)).rejects.toBeInstanceOf(
      DecryptError,
    );
  });

  it("refuses a tampered wrapped key", async () => {
    const wrapped = await wrapVaultKey(opened.kek, generateVaultKey(), AT);
    await expect(
      unwrapVaultKey(opened.kek, `${wrapped.slice(0, -4)}AAAA`, AT),
    ).rejects.toBeInstanceOf(DecryptError);
  });
});

describe("migration from passphrase-derived keys", () => {
  /**
   * The property the whole migration rests on: treating the old PBKDF2 output
   * as the vault key reproduces the old content keys exactly, so clips written
   * before the vault key existed still decrypt afterwards.
   */
  it("reproduces the pre-vault-key content keys bit for bit", async () => {
    const legacyKeys = await deriveKeys(PASSPHRASE, SALT);
    const clip = await encryptText(legacyKeys, "docker compose up -d");

    const migrated = await vaultKeysFrom(opened.legacyVaultKey, SALT);
    expect(await decryptText(migrated, clip)).toBe("docker compose up -d");
  });

  it("keeps working after the passphrase changes", async () => {
    // Day one: an old account, clips encrypted under the legacy derivation.
    const vaultKey = opened.legacyVaultKey;
    const keys = await vaultKeysFrom(vaultKey, SALT);
    const clip = await encryptText(keys, "git reset --soft HEAD~1");

    // Rotation re-wraps 32 bytes. No clip is touched.
    const next = await openVault("an entirely different passphrase", SALT);
    const rewrapped = await wrapVaultKey(next.kek, vaultKey, AT);

    const recovered = await unwrapVaultKey(next.kek, rewrapped, AT);
    expect(await decryptText(await vaultKeysFrom(recovered, SALT), clip)).toBe(
      "git reset --soft HEAD~1",
    );

    // And the old passphrase no longer opens it.
    await expect(
      unwrapVaultKey(opened.kek, rewrapped, AT),
    ).rejects.toBeInstanceOf(DecryptError);
  });

  it("gives different accounts different content keys", async () => {
    const other = await openVault(PASSPHRASE, randomSalt());
    const a = await vaultKeysFrom(opened.legacyVaultKey, SALT);
    const b = await vaultKeysFrom(other.legacyVaultKey, SALT);
    const clip = await encryptText(a, "secret");
    await expect(decryptText(b, clip)).rejects.toBeInstanceOf(DecryptError);
  });
});

describe("passphrase proof", () => {
  it("is stable for one passphrase and differs across passphrases", async () => {
    const again = await openVault(PASSPHRASE, SALT);
    const other = await openVault("not the passphrase", SALT);
    expect(again.authProof).toBe(opened.authProof);
    expect(other.authProof).not.toBe(opened.authProof);
  });

  it("is independent of the key material it sits beside", async () => {
    // A migrated account's vault key is the PBKDF2 master itself; the proof
    // goes to the server at rotation, so it must not be that value.
    expect(opened.authProof).not.toBe(opened.legacyVaultKey);

    // Nor can it stand in for the KEK: as a key it opens nothing.
    const wrapped = await wrapVaultKey(opened.kek, generateVaultKey(), AT);
    const asKey = await crypto.subtle.importKey(
      "raw",
      fromBase64Url(opened.authProof),
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    await expect(unwrapVaultKey(asKey, wrapped, AT)).rejects.toBeInstanceOf(
      DecryptError,
    );
  });

  it("hashes the way the Worker does: SHA-256 of the string, base64url", async () => {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(opened.authProof),
    );
    expect(await authHashOf(opened.authProof)).toBe(
      toBase64Url(new Uint8Array(digest)),
    );
  });
});

describe("a wrapped key bound to its account and epoch", () => {
  const at = { account: "usr_1", epoch: 7 };

  it("opens as what it was wrapped as", async () => {
    const { kek } = await openVault(PASSPHRASE, SALT);
    const vaultKey = generateVaultKey();
    const wrapped = await wrapVaultKey(kek, vaultKey, at);
    expect(wrapped).toMatch(/^k2\./);
    expect(await unwrapVaultKey(kek, wrapped, at)).toBe(vaultKey);
  });

  it("does not open as another epoch's, another account's, or an unbound one", async () => {
    const { kek } = await openVault(PASSPHRASE, SALT);
    const wrapped = await wrapVaultKey(kek, generateVaultKey(), at);
    await expect(unwrapVaultKey(kek, wrapped, { ...at, epoch: 8 })).rejects.toBeInstanceOf(DecryptError);
    await expect(unwrapVaultKey(kek, wrapped, { ...at, account: "usr_2" })).rejects.toBeInstanceOf(DecryptError);
    await expect(unwrapVaultKey(kek, wrapped.replace(/^k2/, "k1"), at)).rejects.toBeInstanceOf(DecryptError);
  });

  it("is still read in the older form, which says neither", async () => {
    const { kek } = await openVault(PASSPHRASE, SALT);
    const vaultKey = generateVaultKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, kek, fromBase64Url(vaultKey));
    const older = `k1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`;
    expect(await unwrapVaultKey(kek, older, at)).toBe(vaultKey);
  });
});

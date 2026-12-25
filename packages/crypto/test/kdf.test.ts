/** Which function turns a passphrase into keys is per account (decisions §66). */

import { describe, expect, it } from "vitest";
import { ARGON2ID, DecryptError, isKnownKdf, openVault, unwrapVaultKey, generateVaultKey, wrapVaultKey } from "../src/index";
import { argon2idMaster } from "../src/argon2id";

const PASSPHRASE = "correct horse battery staple";
const SALT = "AAECAwQFBgcICQoLDA0ODw";
const context = { account: "usr_1", epoch: 0 };

describe("the passphrase's KDF", () => {
  it("derives what another Argon2id implementation does", async () => {
    // From Node's own crypto.argon2Sync: 64 MiB, 3 passes, 1 lane, 32 bytes.
    const master = await argon2idMaster("correct horse", new Uint8Array(16).map((_, i) => i));
    expect(Buffer.from(master).toString("hex")).toBe("e3c889ca40ed01e6b6771fc8a5bf16e35ad60b41c9bd5d7e6d63adf51e50b0fd");
  });

  it("is PBKDF2 unless the account says otherwise", async () => {
    const [unsaid, none] = await Promise.all([openVault(PASSPHRASE, SALT), openVault(PASSPHRASE, SALT, null)]);
    expect(none.authProof).toBe(unsaid.authProof);
    expect((await openVault(PASSPHRASE, SALT, ARGON2ID)).authProof).not.toBe(unsaid.authProof);
  });

  it("wraps and opens a vault key under Argon2id, and only under it", async () => {
    const vaultKey = generateVaultKey();
    const opened = await openVault(PASSPHRASE, SALT, ARGON2ID);
    const wrapped = await wrapVaultKey(opened.kek, vaultKey, context);
    const again = await openVault(PASSPHRASE, SALT, ARGON2ID);
    expect(await unwrapVaultKey(again.kek, wrapped, context)).toBe(vaultKey);
    expect(again.authProof).toBe(opened.authProof);
    await expect(unwrapVaultKey((await openVault(PASSPHRASE, SALT)).kek, wrapped, context)).rejects.toThrow(DecryptError);
    await expect(unwrapVaultKey((await openVault("another", SALT, ARGON2ID)).kek, wrapped, context)).rejects.toThrow(DecryptError);
  });

  it("reads a passphrase typed in either Unicode form", async () => {
    const [composed, decomposed] = await Promise.all(["caf\u00e9", "cafe\u0301"].map((p) => openVault(p, SALT, ARGON2ID)));
    expect(composed!.authProof).toBe(decomposed!.authProof);
  });

  it("asks for an update on one it doesn't know, rather than calling the passphrase wrong", async () => {
    const opening = openVault(PASSPHRASE, SALT, "argon2id-v9");
    await expect(opening).rejects.toThrow(/update/i);
    await expect(opening).rejects.not.toBeInstanceOf(DecryptError);
    expect([isKnownKdf(null), isKnownKdf(ARGON2ID), isKnownKdf("argon2id-v9"), isKnownKdf(7)]).toEqual([true, true, false, false]);
  });
});

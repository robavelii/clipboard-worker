/** A file's name is another device's say-so, and must not disguise what it is. */

import { expect, it } from "vitest";
import { generateBlobKey, generateVaultKey, randomSalt } from "@clipsync/crypto";
import { readClip, ringKeysFrom, ringOf, sealFile } from "@clipsync/client/ring";
import { safeName } from "../src/receive";

async function received(name: string) {
  const keys = await ringKeysFrom(ringOf(generateVaultKey(), 0), randomSalt());
  const sealed = await sealFile(keys, "usr_1", "phone", "file", {
    name, mime: "application/octet-stream", size: 3, sha256: "ab", chunks: 1, blobId: "b", key: generateBlobKey(),
  });
  return readClip(keys, { ...sealed, deviceId: "phone" }, "usr_1");
}

it("shows a name in the order it is written", async () => {
  // Displayed as "invoiceexe.pdf": the override runs the rest backwards.
  const { file, text } = await received("invoice\u202Efdp.exe");
  expect(file!.name).toBe("invoice_fdp.exe");
  expect(text).toBe(file!.name);
});

it("replaces every character that turns text around or breaks the line", async () => {
  for (const c of ["\u202A", "\u202B", "\u202D", "\u2066", "\u2067", "\u2068", "\u2069", "\u202C", "\u2028", "\u0007", "\n"]) {
    expect((await received(`a${c}b.txt`)).file!.name).toBe("a_b.txt");
  }
});

it("leaves ordinary names in any script alone", async () => {
  for (const name of ["report (1).pdf", "ሰነድ.pdf", "דוח 2026.pdf", "تقرير\u200F.pdf", "👩‍💻.png"]) {
    expect((await received(name)).file!.name).toBe(name);
  }
});

it("saves under a name that can't start a dot-file", () => {
  expect(safeName("../.bash_aliases")).toBe("bash_aliases");
});

/**
 * Signs a release's SHA256SUMS (decisions §34), for the Release workflow:
 *
 *   RELEASE_SIGNING_KEY=<private key, PEM> node sign-release.mjs <SHA256SUMS> [<public keys file>]
 *
 * Writes <SHA256SUMS>.sig, a raw Ed25519 signature. Agents carry the public
 * keys and refuse a release none of them signed, so a key they don't carry
 * signs nothing here.
 */

import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { releaseKeyFile, splitKeys } from "./build-id.mjs";

function fail(why) {
  console.error(why);
  process.exit(1);
}

const [file, publicKeys = releaseKeyFile] = process.argv.slice(2);
if (!file) fail("usage: node sign-release.mjs <SHA256SUMS> [<public keys file>]");
if (!process.env.RELEASE_SIGNING_KEY) fail("RELEASE_SIGNING_KEY is not set (decisions §34)");

let key;
try {
  key = createPrivateKey(process.env.RELEASE_SIGNING_KEY);
} catch {
  // The error is not repeated: it could quote the key.
  fail("RELEASE_SIGNING_KEY is not a private key in PEM form");
}
const same = (pem) => createPublicKey(pem).equals(createPublicKey(key));
if (!splitKeys(readFileSync(publicKeys, "utf8")).some(same)) {
  fail(`RELEASE_SIGNING_KEY is not one of the release keys in ${publicKeys}, so agents would refuse this release`);
}
writeFileSync(`${file}.sig`, sign(null, readFileSync(file), key));
console.log(`signed ${file}`);

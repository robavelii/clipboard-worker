/**
 * Makes the key that signs releases (decisions §34). Once per repository, by
 * whoever owns it:
 *
 *   node scripts/new-release-key.mjs <owner/repo> <backup file>
 *
 * The private key goes to the repository's `release` environment on GitHub,
 * which only the workflow of a v* tag can read, and to the backup file. The
 * public key goes to apps/agent/release-key.pub, to be committed. Neither is
 * printed. Needs `gh`, signed in as an admin of the repository.
 */

import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { releaseKeyFile, splitKeys } from "./build-id.mjs";

function fail(why) {
  console.error(why);
  process.exit(1);
}

const [repo, backup, publicKeys = releaseKeyFile] = process.argv.slice(2);
if (!repo || !backup) fail("usage: node scripts/new-release-key.mjs <owner/repo> <backup file>");
if (existsSync(publicKeys) && splitKeys(readFileSync(publicKeys, "utf8")).length > 0) {
  fail(`${publicKeys} already holds a key. To replace it, see decisions §34: a new key signs nothing until agents carry it.`);
}

function gh(args, input = "") {
  const ran = spawnSync("gh", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
  if (ran.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed${ran.error ? `: ${ran.error.message}` : ""}`);
  return ran.stdout;
}

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const secret = privateKey.export({ type: "pkcs8", format: "pem" });
// First, and only if there is no such file: GitHub never shows a secret again.
writeFileSync(backup, secret, { mode: 0o600, flag: "wx" });
try {
  const environment = `repos/${repo}/environments/release`;
  const policies = `${environment}/deployment-branch-policies`;
  gh(
    ["api", "--method", "PUT", environment, "--input", "-"],
    JSON.stringify({ deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } }),
  );
  // An earlier try may have got this far.
  const allowed = gh(["api", policies, "--jq", ".branch_policies[] | .type + \" \" + .name"]).split("\n").filter(Boolean);
  if (allowed.some((ref) => ref !== "tag v*")) throw new Error(`the release environment already lets in ${allowed.join(", ")}`);
  if (allowed.length === 0) gh(["api", "--method", "POST", policies, "-f", "name=v*", "-f", "type=tag"]);
  gh(["secret", "set", "RELEASE_SIGNING_KEY", "--repo", repo, "--env", "release"], secret);
} catch (err) {
  rmSync(backup, { force: true });
  fail(err.message);
}
writeFileSync(publicKeys, publicKey.export({ type: "spki", format: "pem" }));

console.log(`GitHub has the private key, for v* tags of ${repo} only.
Commit ${publicKeys}: agents built from it accept only releases this key signed.
Move ${backup} into your password manager, then delete the file. Without a copy,
losing GitHub's means reinstalling every agent by hand.`);

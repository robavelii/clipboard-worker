/**
 * The build stamp shown by `clipsync status` and the tray panel.
 *
 * `git describe --always --dirty` gives the commit, suffixed `-dirty` when
 * the tree had uncommitted changes -- enough to tell at a glance whether a
 * running binary is the code you think it is. Falls back to "unknown" outside
 * a git checkout, such as a source tarball. A release build sets
 * CLIPSYNC_BUILD_ID to its tag instead.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Where a standalone agent looks for newer releases of itself: the GitHub
 * releases of the repo it was built from (GITHUB_REPOSITORY in CI). Baked in
 * at build time, never taken from the server -- see decisions §34.
 */
export function releasesUrl() {
  if (process.env.CLIPSYNC_RELEASES) return process.env.CLIPSYNC_RELEASES;
  const repo = process.env.GITHUB_REPOSITORY || "robavelii/clipboard-worker";
  return `https://github.com/${repo}/releases`;
}

export function buildId() {
  if (process.env.CLIPSYNC_BUILD_ID) return process.env.CLIPSYNC_BUILD_ID;
  try {
    return execFileSync("git", ["describe", "--always", "--dirty"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

/** The public halves of the keys that sign releases, in PEM form. */
export const releaseKeyFile = fileURLToPath(new URL("../apps/agent/release-key.pub", import.meta.url));

/** The keys in a file of PEM blocks, one after another. */
export function splitKeys(pem) {
  return pem.match(/-----BEGIN PUBLIC KEY-----[^-]+-----END PUBLIC KEY-----/g) ?? [];
}

/**
 * The keys an agent accepts its next release from, baked in at build time
 * (decisions §34). CLIPSYNC_RELEASE_KEYS names another file, for a test build
 * that updates from releases of its own. A release built with none would
 * refuse every later one, so it isn't built.
 */
export function releaseKeys(build = buildId(), file = process.env.CLIPSYNC_RELEASE_KEYS || releaseKeyFile) {
  const keys = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (/^v\d+\.\d+\.\d+$/.test(build) && splitKeys(keys).length === 0) {
    throw new Error(`${build} has no release key in ${file}, so it could never update itself: see scripts/new-release-key.mjs`);
  }
  return keys;
}

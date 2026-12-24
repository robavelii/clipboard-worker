import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { releaseKeys } from "../../../scripts/build-id.mjs";

/** The scripts that make a release key and sign with it (decisions §34). */
const script = (name: string) => fileURLToPath(new URL(`../../../scripts/${name}`, import.meta.url));
const temp = () => mkdtempSync(join(tmpdir(), "clipsync-sign-"));

function pair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    private: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    public: publicKey.export({ type: "spki", format: "pem" }) as string,
  };
}

describe("sign-release.mjs", () => {
  function run(privateKey: string | undefined, publicKeys: string) {
    const dir = temp();
    const sums = join(dir, "SHA256SUMS");
    const keys = join(dir, "release-key.pub");
    writeFileSync(sums, `${"a".repeat(64)}  clipsync-linux-x64.gz\n`);
    writeFileSync(keys, publicKeys);
    const env: NodeJS.ProcessEnv = { ...process.env, RELEASE_SIGNING_KEY: privateKey };
    if (privateKey === undefined) delete env.RELEASE_SIGNING_KEY;
    const ran = spawnSync(process.execPath, [script("sign-release.mjs"), sums, keys], { encoding: "utf8", env });
    return { ...ran, sums, sig: `${sums}.sig` };
  }

  it("writes a signature the public key verifies", () => {
    const key = pair();
    const ran = run(key.private, key.public);
    expect(ran.stderr).toBe("");
    expect(ran.status).toBe(0);
    expect(verify(null, readFileSync(ran.sums), createPublicKey(key.public), readFileSync(ran.sig))).toBe(true);
  });

  it("signs nothing with a key agents don't carry", () => {
    const ran = run(pair().private, pair().public);
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toMatch(/not one of the release keys/);
    expect(existsSync(ran.sig)).toBe(false);
  });

  it("fails without a key, and never prints a broken one", () => {
    expect(run(undefined, pair().public).stderr).toMatch(/RELEASE_SIGNING_KEY is not set/);
    const broken = run("not-a-pem-file", pair().public);
    expect(broken.status).not.toBe(0);
    expect(broken.stderr + broken.stdout).not.toContain("not-a-pem-file");
  });
});

describe("releaseKeys", () => {
  it("won't build a release that could never update itself", () => {
    const empty = join(temp(), "release-key.pub");
    expect(() => releaseKeys("v1.2.3", empty)).toThrow(/no release key/);
    writeFileSync(empty, "");
    expect(() => releaseKeys("v1.2.3", empty)).toThrow(/no release key/);
    expect(releaseKeys("abc1234", empty)).toBe("");
    const key = pair();
    writeFileSync(empty, key.public);
    expect(releaseKeys("v1.2.3", empty)).toBe(key.public);
  });
});

describe.skipIf(process.platform === "win32")("new-release-key.mjs", () => {
  /** Runs it with a stand-in `gh` that records its arguments and input. */
  function run(dir = temp(), ghFails = false, policies = "") {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\necho "$*" >> "${dir}/calls"\n${ghFails ? "exit 1" : ""}\ncase "$1" in secret|api) cat >> "${dir}/$1-input" ;; esac\ncase "$*" in *--jq*) printf '%s' "${policies}" ;; esac\n`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    const backup = join(dir, "backup.pem");
    const keys = join(dir, "release-key.pub");
    const ran = spawnSync(process.execPath, [script("new-release-key.mjs"), "o/r", backup, keys], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
    const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
    return { ...ran, dir, backup, keys, read };
  }

  it("gives GitHub the private key and the repository the public one", () => {
    const ran = run();
    expect(ran.stderr).toBe("");
    const secret = ran.read("secret-input");
    const derived = createPublicKey(createPrivateKey(secret)).export({ type: "spki", format: "pem" });
    expect(readFileSync(ran.keys, "utf8")).toBe(derived);
    expect(readFileSync(ran.backup, "utf8")).toBe(secret);
    expect(statSync(ran.backup).mode & 0o777).toBe(0o600);
    // Neither the screen nor the process list shows it.
    const body = secret.split("\n")[1]!;
    expect(ran.stdout + ran.read("calls")).not.toContain(body);
    expect(ran.read("calls")).toContain("secret set RELEASE_SIGNING_KEY --repo o/r --env release");
  });

  it("lets only version tags reach it", () => {
    const ran = run();
    const calls = ran.read("calls").split("\n");
    const policy = calls.findIndex((c) => c.includes("--method POST"));
    expect(calls[policy]).toContain("name=v*");
    expect(calls[policy]).toContain("type=tag");
    // The limits are in place before the key is.
    expect(policy).toBeLessThan(calls.findIndex((c) => c.startsWith("secret set")));
  });

  it("picks up after an earlier try, but not in an environment open to more", () => {
    const again = run(temp(), false, "tag v*\n");
    expect(again.status).toBe(0);
    expect(again.read("calls")).not.toContain("--method POST");

    const open = run(temp(), false, "tag v*\nbranch main\n");
    expect(open.status).not.toBe(0);
    expect(open.stderr).toMatch(/already lets in .*branch main/);
    expect(open.read("calls")).not.toContain("secret set");
  });

  it("never replaces a key there already is", () => {
    const first = run();
    const before = [readFileSync(first.keys, "utf8"), readFileSync(first.backup, "utf8")];
    const again = run(first.dir);
    expect(again.status).not.toBe(0);
    expect([readFileSync(first.keys, "utf8"), readFileSync(first.backup, "utf8")]).toEqual(before);
  });

  it("leaves no public key behind when GitHub didn't take the private one", () => {
    const ran = run(temp(), true);
    expect(ran.status).not.toBe(0);
    expect(existsSync(ran.keys)).toBe(false);
    expect(existsSync(ran.backup)).toBe(false);
  });
});

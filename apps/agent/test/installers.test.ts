import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const scripts = join(import.meta.dirname, "..", "..", "..", "scripts");

const has = (tool: string) => {
  try {
    execFileSync("which", [tool], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

// The Worker serves these (apps/worker/src/routes/install.ts). A syntax
// error in one would only surface on someone's machine, mid-install.
describe("installer scripts", () => {
  it.each(["sh", "dash", "bash"].filter(has))("install.sh parses under %s", (shell) => {
    execFileSync(shell, ["-n", join(scripts, "install.sh")]);
  });

  // PowerShell alone can take over 7 s to start on a CI runner.
  it.skipIf(!has("pwsh"))("install.ps1 parses under PowerShell", { timeout: 60_000 }, () => {
    // The path goes through the environment: arguments after -Command are
    // joined into the command, not passed as $args.
    const check =
      "$e = $null; [System.Management.Automation.Language.Parser]::ParseFile($env:INSTALL_PS1, [ref]$null, [ref]$e) | Out-Null; " +
      'if ($e) { $e | ForEach-Object { "line $($_.Extent.StartLineNumber): $($_.Message)" }; exit 1 }';
    const run = spawnSync("pwsh", ["-NoProfile", "-Command", check], {
      encoding: "utf8",
      env: { ...process.env, INSTALL_PS1: join(scripts, "install.ps1") },
    });
    expect(run.stdout + run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  // The documented command fetches the file from GitHub, where nobody fills it
  // in. curl reads a local folder in place of the release, and the clipsync in
  // it notes what it is asked to do.
  it.skipIf(process.platform === "win32")("install.sh works as it is in the repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "clipsync-installer-"));
    const run = (env: Record<string, string>) =>
      spawnSync("sh", [join(scripts, "install.sh")], {
        encoding: "utf8",
        env: { PATH: process.env.PATH!, HOME: dir, CLIPSYNC_LINK: "0", ...env },
      });
    try {
      mkdirSync(join(dir, "bin"));
      const curl = join(dir, "bin", "curl");
      writeFileSync(curl, "#!/bin/sh\nexit 1\n");
      chmodSync(curl, 0o755);
      const offline = run({ PATH: `${join(dir, "bin")}:${process.env.PATH}` });
      expect(offline.stderr).toContain("https://github.com/robavelii/clipboard-worker/releases/latest/download/clipsync-");

      const program = join(dir, "clipsync");
      writeFileSync(program, '#!/bin/sh\n[ "$1" = status ] && echo "Not configured"\nexit 0\n');
      chmodSync(program, 0o755);
      const target = `${process.platform}-${process.arch}`;
      execFileSync("tar", ["-czf", join(dir, `clipsync-${target}.tar.gz`), "-C", dir, "clipsync"]);
      const sum = createHash("sha256").update(readFileSync(join(dir, `clipsync-${target}.tar.gz`))).digest("hex");
      writeFileSync(join(dir, "SHA256SUMS"), `${sum}  clipsync-${target}.tar.gz\n`);
      const base = { CLIPSYNC_DOWNLOAD_BASE: `file://${dir}` };
      expect(run(base).stdout).toContain("clipsync link --url https://clip.rfh.et`");
      expect(run({ ...base, CLIPSYNC_URL: "https://clip.example.org" }).stdout).toContain(
        "clipsync link --url https://clip.example.org`",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!has("pwsh"))("install.ps1 works as it is in the repository", { timeout: 60_000 }, () => {
    const script = join(scripts, "install.ps1");
    const fetches = "function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing) throw \"fetch $Uri\" }; . $env:INSTALL_PS1";
    const run = spawnSync("pwsh", ["-NoProfile", "-Command", fetches], {
      encoding: "utf8",
      env: { ...process.env, INSTALL_PS1: script },
    });
    expect(run.stdout + run.stderr).toContain("fetch https://github.com/robavelii/clipboard-worker/releases/latest/download/clipsync-windows-x64.zip");
  });

  it("keep both placeholders the Worker fills in", () => {
    for (const name of ["install.sh", "install.ps1"]) {
      const text = readFileSync(join(scripts, name), "utf8");
      expect(text, name).toContain("__CLIPSYNC_URL__");
      expect(text, name).toContain("__CLIPSYNC_REPO__");
    }
  });
});

// `clipsync update` tells a checkout to run this after `git pull`. Every tool
// it calls is a stand-in that notes the call, so nothing real is installed.
describe.skipIf(process.platform === "win32")("install-agent.sh", () => {
  function install(npm: string) {
    const dir = mkdtempSync(join(tmpdir(), "clipsync-installer-"));
    try {
      const calls = join(dir, "calls");
      const bin = join(dir, "bin");
      for (const d of ["bin", "scripts", "home"]) mkdirSync(join(dir, d));
      copyFileSync(join(scripts, "install-agent.sh"), join(dir, "scripts", "install-agent.sh"));
      const tool = (name: string, body: string) => {
        writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >>"${calls}"\n${body}\n`);
        chmodSync(join(bin, name), 0o755);
      };
      tool("npm", npm);
      tool("node", "");
      tool("cargo", "");
      writeFileSync(join(bin, "uname"), "#!/bin/sh\necho Linux\n");
      chmodSync(join(bin, "uname"), 0o755);
      writeFileSync(calls, "");
      const run = spawnSync("bash", [join(dir, "scripts", "install-agent.sh")], {
        encoding: "utf8",
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: join(dir, "home") },
      });
      return { status: run.status, out: run.stdout + run.stderr, calls: readFileSync(calls, "utf8").trim().split("\n") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const at = (calls: string[], what: RegExp) => calls.findIndex((c) => what.test(c));

  it("installs the dependencies a pull may have added before it builds", () => {
    const { status, calls } = install("");
    expect(status).toBe(0);
    expect(at(calls, /^npm (ci|install)\b/)).toBeGreaterThanOrEqual(0);
    expect(at(calls, /^npm (ci|install)\b/)).toBeLessThan(at(calls, /@clipsync\/agent/));
  });

  it("still installs the agent when the tray can't be built", () => {
    const { status, calls, out } = install('case "$*" in *desktop*) exit 1;; esac');
    expect(status).toBe(0);
    expect(at(calls, /^node .*clipsync\.mjs install$/)).toBeGreaterThan(at(calls, /@clipsync\/desktop/));
    expect(out).toContain("could not build the tray app");
  });

  it("stops, and installs nothing, when the agent can't be built", () => {
    const { status, calls } = install('case "$*" in *agent*) exit 1;; esac');
    expect(status).not.toBe(0);
    expect(at(calls, /^node /)).toBe(-1);
  });
});

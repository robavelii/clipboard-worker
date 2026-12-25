/**
 * Stopping the Windows supervisor by the pid it wrote down. Windows hands a
 * pid out again once its process is gone, and a supervisor killed with the
 * power button leaves its file behind.
 *
 * Runs everywhere, asking this machine about real processes. The Release
 * workflow runs it on Windows, where the question is the one users' machines get.
 */

import { afterEach, expect, it } from "vitest";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { supervisorPaths, uninstallService, type Exec } from "../src/service";

const env = { LOCALAPPDATA: "", USERNAME: "rob" };
const children: ChildProcess[] = [];
afterEach(() => void children.splice(0).forEach((child) => child.kill("SIGKILL")));

/** The scheduled task is pretend; what a pid is running is not. */
const exec: Exec = (cmd, args) => {
  if (cmd === "schtasks") return { code: 0, output: "" };
  const pid = /ProcessId\s*=\s*(\d+)/.exec(args.join(" "))?.[1] ?? "0";
  const [tool, toolArgs] = process.platform === "win32" ? [cmd, args] : ["ps", ["-ww", "-o", "args=", "-p", pid]];
  const res = spawnSync(tool, toolArgs, { encoding: "utf8", windowsHide: true });
  return { code: res.status ?? -1, output: (res.stdout ?? "").trim() };
};

/** A process that runs until stopped, from a script of this name. */
async function running(script: string, ...args: string[]) {
  const file = join(mkdtempSync(join(tmpdir(), "clipsync-stop-")), script);
  writeFileSync(file, 'console.log("up"); setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, [file, ...args], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  await new Promise((up) => child.stdout!.once("data", up));
  return child;
}

function uninstall(pid: number) {
  const home = mkdtempSync(join(tmpdir(), "clipsync-stop-home-"));
  const { pidFile } = supervisorPaths({ platform: "windows", env, home });
  mkdirSync(dirname(pidFile), { recursive: true });
  writeFileSync(pidFile, String(pid));
  uninstallService({ platform: "windows", env, home, exec });
  return pidFile;
}

/** Whether it ends within a few seconds. */
const ends = (child: ChildProcess) =>
  Promise.race([
    new Promise<boolean>((done) => child.once("exit", () => done(true))),
    new Promise<boolean>((done) => setTimeout(() => done(child.exitCode !== null || child.signalCode !== null), 3_000)),
  ]);

it("stops the supervisor", async () => {
  const supervisor = await running("clipsync.cjs", "supervise");
  const pidFile = uninstall(supervisor.pid!);
  expect(await ends(supervisor)).toBe(true);
  expect(existsSync(pidFile)).toBe(false);
}, 60_000);

it("leaves alone a program that has the pid now", async () => {
  const other = await running("spreadsheet.cjs");
  const pidFile = uninstall(other.pid!);
  expect(await ends(other)).toBe(false);
  expect(existsSync(pidFile)).toBe(false);
}, 60_000);

it("leaves alone another clipsync command that has the pid now", async () => {
  const other = await running("clipsync.cjs", "history");
  uninstall(other.pid!);
  expect(await ends(other)).toBe(false);
}, 60_000);

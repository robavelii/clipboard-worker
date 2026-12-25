/**
 * Each platform's real clipboard, where the test runs on it: the Release
 * workflow runs this file on its Linux (Xvfb), macOS and Windows runners.
 * Elsewhere it skips.
 */

import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { detectClipboard, type ClipboardBackend } from "../src/clipboard";

vi.stubGlobal("__CLIPSYNC_BUILD__", "test");
const { filesTag } = await import("../src/daemon");

const hasXclip = (() => {
  if (process.platform !== "linux" || !process.env.DISPLAY) return false;
  try {
    execFileSync("which", ["xclip"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
/** Copy as a password manager does on this platform: text, marked secret. */
function copyMarked(): void {
  const quiet = { stdio: ["pipe", "ignore", "inherit"] as ("pipe" | "ignore" | "inherit")[] };
  if (process.platform === "darwin") {
    execFileSync("osascript", ["-l", "JavaScript", "-e", `
      ObjC.import('AppKit');
      var pb = $.NSPasteboard.generalPasteboard;
      pb.clearContents;
      pb.setStringForType('marked', 'public.utf8-plain-text');
      pb.setStringForType('', 'org.nspasteboard.ConcealedType');
      if (pb.stringForType('public.utf8-plain-text').js !== 'marked') throw new Error('not kept');`], quiet);
  } else if (process.platform === "win32") {
    execFileSync("powershell.exe", ["-NoProfile", "-STA", "-Command", `
      Add-Type -AssemblyName System.Windows.Forms
      $d = New-Object System.Windows.Forms.DataObject
      $d.SetText('marked')
      $d.SetData('ExcludeClipboardContentFromMonitorProcessing', (New-Object System.IO.MemoryStream(,[byte[]](0,0,0,0))))
      [System.Windows.Forms.Clipboard]::SetDataObject($d, $true)`], quiet);
  } else {
    // xclip offers one target at a time: the mark alone, then.
    execFileSync("xclip", ["-selection", "clipboard", "-t", "x-kde-passwordManagerHint", "-i"], {
      input: "secret",
      stdio: ["pipe", "ignore", "ignore"],
    });
  }
}

const native = hasXclip || process.platform === "darwin" || process.platform === "win32";

describe.skipIf(!native)("this machine's clipboard", () => {
  let clipboard: ClipboardBackend;
  let file: string;

  beforeAll(async () => {
    if (hasXclip) process.env.CLIPSYNC_CLIPBOARD = "x11";
    clipboard = await detectClipboard();
    // Real paths: the clipboard hands /var/... back as /private/var/... on macOS.
    const dir = await realpath(await mkdtemp(join(tmpdir(), "clipsync native ")));
    file = join(dir, "réport ✓.txt");
    await writeFile(file, "a received file");
  }, 60_000);
  afterAll(() => clipboard?.close?.());

  it("round-trips text", async () => {
    await clipboard.write("native ✓ text");
    expect(await clipboard.read()).toBe("native ✓ text");
  }, 60_000);

  // AppleScript's «class furl» coerced copied text into a path, so every
  // text copy on macOS read as a missing file and was never sent.
  it("finds no files behind copied text", async () => {
    for (const text of ["86 characters", "notes/today.txt", "/etc"]) {
      await clipboard.write(text);
      expect(await clipboard.readFiles!(), text).toEqual([]);
    }
  }, 60_000);

  // Ten times, with text in between so a file left from the last round
  // can't pass: on macOS a write is lost only now and then (decisions §37).
  it("puts a file on the clipboard as a file", async () => {
    for (let round = 0; round < 10; round++) {
      await clipboard.write(`between files ${round}`);
      await clipboard.writeFilePath!(file);
      const files = await clipboard.readFiles!();
      expect(await Promise.all(files.map((f) => realpath(f))), `round ${round}`).toEqual([file]);
    }
  }, 120_000);

  it("knows a file it put there, whatever its name", async () => {
    const named = join(await mkdtemp(join(tmpdir(), "clipsync-native-")), "café ሰላም.txt");
    await writeFile(named, "hello");
    await clipboard.writeFilePath!(named);
    expect(await filesTag(await clipboard.readFiles!())).toBe(await filesTag([named]));
  }, 60_000);

  it("knows a copy marked secret from an ordinary one", async () => {
    copyMarked();
    expect(await clipboard.isSecret!()).toBe(true);
    await clipboard.write("not marked");
    expect(await clipboard.isSecret!()).toBe(false);
  }, 60_000);

  it("announces a change", async () => {
    let changes = 0;
    const watch = await clipboard.watch!(() => changes++, () => undefined);
    try {
      await clipboard.write(`changed ${Date.now()}`);
      for (let i = 0; i < 50 && changes === 0; i++) await new Promise((r) => setTimeout(r, 100));
      expect(changes).toBeGreaterThan(0);
    } finally {
      watch.stop();
    }
  }, 60_000);
});

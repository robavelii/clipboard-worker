/** Choosing a passphrase: a strong one is offered, and an easily guessed one refused. */

import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { suggestPassphrase, weakness } from "@clipsync/client/passphrase";

afterEach(() => {
  vi.resetModules();
  vi.doUnmock("node:process");
  vi.restoreAllMocks();
});

it("suggests six words, different every time, that pass its own check", async () => {
  const made = await Promise.all(Array.from({ length: 50 }, () => suggestPassphrase()));
  expect(new Set(made).size).toBe(50);
  for (const phrase of made) {
    expect(phrase).toMatch(/^[a-z]+( [a-z]+){5}$/);
    expect(await weakness(phrase)).toBeNull();
  }
});

it("refuses what a guesser tries first", async () => {
  const words = ["pass", "word"].join("");
  for (const weak of ["short", `${words}1234!`, "qwertyuiop12", "aaaaaaaaaaaaaaaa", "clipsync2026", "Summer2026!!"]) {
    expect(await weakness(weak), weak).toMatch(/too easy to guess/);
  }
});

it("counts the account's own address as a guess", async () => {
  expect(await weakness("almaz.tesfaye1990", ["almaz.tesfaye@example.org"])).toMatch(/too easy to guess/);
});

it("takes any long enough passphrase, in any script, quickly", async () => {
  expect(await weakness("four quite unrelated words")).toBeNull();
  expect(await weakness("ሰማያዊ ድመት ከተራራ ላይ ዘለለ")).toBeNull();
  const started = performance.now();
  expect(await weakness("long unrelated words ".repeat(5_000))).toBeNull();
  expect(performance.now() - started).toBeLessThan(2_000);
});

/** The prompt, answered by a script rather than a person. */
async function answering(...lines: string[]) {
  const stdin = new PassThrough();
  const shown: string[] = [];
  const stdout = { write: (text: string) => shown.push(text) };
  vi.doMock("node:process", async (original) => ({ ...(await original<object>()), stdin, stdout }));
  vi.spyOn(console, "log").mockImplementation((...args) => void shown.push(args.join(" ")));
  const { askNewPassphrase, closePrompts } = await import("../src/prompt");
  stdin.end(lines.map((l) => `${l}\n`).join(""));
  const answer = askNewPassphrase().finally(closePrompts);
  return { answer, shown };
}

it("takes a strong one typed twice", async () => {
  const { answer } = await answering("four quite unrelated words", "four quite unrelated words");
  expect(await answer).toBe("four quite unrelated words");
});

it("shows the one it suggests", async () => {
  const { answer, shown } = await answering("", "not what was suggested");
  await expect(answer).rejects.toThrow(/do not match/);
  expect(shown.join("\n")).toMatch(/\n?\s+[a-z]+( [a-z]+){5}/);
});

it("stops a script that gives a weak one, before anything is made", async () => {
  await expect((await answering("abcd1234", "abcd1234")).answer).rejects.toThrow(/too easy to guess/);
});

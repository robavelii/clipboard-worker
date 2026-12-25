/** Minimal interactive prompts. No dependency is worth taking for this. */

import { createInterface, type Interface } from "node:readline";
import { stdin, stdout } from "node:process";
import { suggestPassphrase, weakness } from "@clipsync/client/passphrase";

const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const BACKSPACE = "\u007f";

/**
 * Lines are buffered rather than read per question.
 *
 * `rl.question()` only captures input that arrives while it is pending, and a
 * piped stdin delivers every line in a single chunk -- so answers 2..n are
 * emitted before the second question is asked, and dropped. Queuing them makes
 * scripted enrolment (`printf ... | clipsync login`) work the same as typing.
 */
const buffered: string[] = [];
const waiting: Array<(line: string) => void> = [];
let reader: Interface | null = null;
let ended = false;

function wire(): void {
  if (reader) return;
  reader = createInterface({ input: stdin });
  reader.on("line", (line) => {
    const next = waiting.shift();
    if (next) next(line);
    else buffered.push(line);
  });
  reader.on("close", () => {
    ended = true;
    // Unblock anything still waiting; the caller validates the empty answer.
    for (const next of waiting.splice(0)) next("");
  });
}

function nextLine(): Promise<string> {
  wire();
  const line = buffered.shift();
  if (line !== undefined) return Promise.resolve(line);
  if (ended) return Promise.resolve("");
  return new Promise((resolve) => waiting.push(resolve));
}

/** Releases stdin so the process can exit. Safe to call when unused. */
export function closePrompts(): void {
  reader?.close();
  reader = null;
}

export async function ask(question: string): Promise<string> {
  stdout.write(question);
  const answer = (await nextLine()).trim();
  if (!stdin.isTTY) stdout.write("\n");
  return answer;
}

/** Reads without echoing. Falls back to a visible prompt when not a TTY. */
export async function askSecret(question: string): Promise<string> {
  if (!stdin.isTTY) return ask(question);

  stdout.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  return new Promise<string>((resolve, reject) => {
    let value = "";

    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      stdout.write("\n");
    };

    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\n" || char === "\r" || char === CTRL_D) {
          cleanup();
          resolve(value);
          return;
        }
        if (char === CTRL_C) {
          cleanup();
          reject(new Error("cancelled"));
          return;
        }
        if (char === BACKSPACE || char === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (char >= " ") value += char;
      }
    };

    stdin.on("data", onData);
  });
}

/**
 * A new passphrase: the one suggested, or the owner's own if it is hard enough
 * to guess. Asked for twice, because a mistyped one is unrecoverable: it is
 * the only key to the clipboard history. At a terminal a refusal asks again; a
 * script's answers can't change, so there it is an error.
 *
 * `known` is what a guesser would know, such as the account's address. With
 * `mayExist` the account may turn out to have its passphrase already, so at a
 * terminal a weak one is let through for the caller to check once it knows.
 */
export async function askNewPassphrase(
  { known = [], mayExist = false }: { known?: string[]; mayExist?: boolean } = {},
): Promise<string> {
  const suggested = await suggestPassphrase();
  console.log(`\nA passphrase nobody will guess:\n\n  ${suggested}\n`);
  console.log(
    mayExist
      ? "For a new account, press Enter to use it, or type your own. If the account\nalready has a passphrase, type that."
      : "Press Enter to use it, or type your own.",
  );
  for (;;) {
    const typed = await askSecret("Encryption passphrase: ");
    let problem = typed ? await weakness(typed, known) : null;
    if (mayExist && stdin.isTTY) problem = null;
    if (!problem) {
      const again = await askSecret(typed ? "Confirm passphrase: " : "Save it somewhere safe, then type it here: ");
      if (again === (typed || suggested)) return again;
      problem = "passphrases do not match";
    }
    if (!stdin.isTTY) throw new Error(problem);
    console.log(problem);
  }
}

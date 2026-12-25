/**
 * Choosing a new passphrase (decisions §68): suggest a strong one, and refuse
 * one that could be guessed.
 *
 * Only the client can: the server never sees a passphrase. Only for a new one:
 * an account that already has a weak passphrase must still open.
 *
 * Both lists of words are loaded when somebody is choosing, not before.
 */

/** 2048 words, so 11 bits each: 66 in all. */
const WORDS = 6;

/**
 * Guesses a passphrase must take. A server's wrapped key can be guessed at
 * offline, and 600,000 rounds of PBKDF2 hold one graphics card to very roughly
 * ten thousand a second, so this is some years of one.
 */
const ENOUGH_GUESSES_LOG10 = 12;

/** zxcvbn slows down sharply with length, and past this it can't matter. */
const CHECKED_CHARS = 100;

export async function suggestPassphrase(): Promise<string> {
  const { wordlist } = await import("@scure/bip39/wordlists/english.js");
  // 65536 is a multiple of 2048, so no word is likelier than another.
  const picks = crypto.getRandomValues(new Uint16Array(WORDS));
  return Array.from(picks, (n) => wordlist[n % wordlist.length]).join(" ");
}

/**
 * Why this is no good as a new passphrase, or null if it is fine. `known` is
 * what a guesser would know about the owner, such as the account's address.
 */
export async function weakness(passphrase: string, known: string[] = []): Promise<string | null> {
  const { default: zxcvbn } = await import("zxcvbn");
  const hints = ["clipsync", ...known.flatMap((k) => [k, ...k.split(/[^\p{L}\p{N}]+/u)])].filter((k) => k.length > 2);
  const { guesses_log10, feedback } = zxcvbn(passphrase.slice(0, CHECKED_CHARS), hints);
  if (guesses_log10 >= ENOUGH_GUESSES_LOG10) return null;
  const why = feedback.warning ? ` ${feedback.warning.replace(/\.$/, "")}.` : "";
  return `That passphrase is too easy to guess.${why} Use the suggested one, or several unrelated words.`;
}

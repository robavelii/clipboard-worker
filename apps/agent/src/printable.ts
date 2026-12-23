/**
 * Text from elsewhere, made safe to print in a terminal.
 *
 * Device names, file names and clips are whatever another device says they
 * are. A control character in one could redraw the lines around it, such as a
 * list someone is about to agree to, and a direction override could show a
 * name backwards. Each becomes "�", so it is seen rather than obeyed.
 */

const UNSAFE = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

/** For a name or anything else that belongs on one line. */
export function printable(text: string): string {
  return text.replace(UNSAFE, "�");
}

/** For a whole clip: keeps its line breaks and tabs. */
export function printableLines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(UNSAFE, (c) => (c === "\n" || c === "\t" ? c : "�"));
}

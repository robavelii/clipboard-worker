/**
 * Whether this device's clock is right, by the server's (decisions §67).
 *
 * A clip carries its copying device's own time, and a device ignores one more
 * than ten minutes old, so a wrong clock quietly stops sync. The server's word
 * is only ever used to say so. Correcting by it would let a server pass an old
 * clip off as a new copy, which is what that check is there to stop.
 */

const MINUTE = 60_000;
/** Half of those ten minutes: two clocks can each be this wrong and still agree. */
const TOLERANCE_MS = 5 * MINUTE;

/**
 * How far ahead of the server this clock is, in ms (behind is negative), from
 * a response's `Date` header; null if it has none. The server wrote that at
 * some moment between asking and hearing back, so only what falls outside
 * counts: a slow answer, or a sleep half way through, is not a wrong clock.
 */
export function clockOffset(date: string | null, askedAt: number, heardAt: number): number | null {
  const second = Date.parse(date ?? "");
  if (Number.isNaN(second)) return null;
  // The header drops the fraction: it means any time within this second.
  if (second + 1000 <= askedAt) return askedAt - second;
  if (second > heardAt) return heardAt - second;
  return 0;
}

/** What to tell the owner about a clock that is off by this much; null if it's near enough. */
export function clockWarning(offsetMs: number | null): string | null {
  if (offsetMs === null || Math.abs(offsetMs) <= TOLERANCE_MS) return null;
  const minutes = Math.round(Math.abs(offsetMs) / MINUTE);
  const off =
    minutes < 120 ? `${minutes} minutes` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} hours` : `${Math.round(minutes / 1440)} days`;
  return offsetMs < 0
    ? `This device's clock is ${off} slow, so your other devices may ignore what you copy here. Set its date and time to update automatically.`
    : `This device's clock is ${off} fast, so it may ignore what you copy on your other devices. Set its date and time to update automatically.`;
}

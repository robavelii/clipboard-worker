/**
 * Rate limits: per address for the endpoints that must work without a token,
 * and per account for what a signed-in device writes.
 *
 * An address is CF-Connecting-IP, which Cloudflare sets on every request that
 * reaches the Worker and which a client cannot override. Local development
 * is not limited, so the e2e suite and repeated manual runs are unaffected:
 * there the header is absent (Worker tests) or a loopback address, which
 * local workerd fills in from the connection and which the edge never sends.
 */

import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { AuthVars } from "./auth";

type LimiterName = "STRICT_LIMIT" | "UNAUTH_LIMIT";

/** 127.0.0.0/8 and ::1, in the forms a runtime may write them. */
function isLoopback(address: string): boolean {
  const ip = address.trim().toLowerCase().replace(/^::ffff:/, "");
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip) || ip === "::1" || ip === "0:0:0:0:0:0:0:1";
}

/** An IPv6 address as its eight numbers, or null for anything else. */
function ipv6Groups(address: string): number[] | null {
  const ip = address
    .replace(/%.*$/, "")
    .replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) => `${((+a << 8) | +b).toString(16)}:${((+c << 8) | +d).toString(16)}`);
  const halves = ip.split("::").map((half) => (half ? half.split(":") : []));
  const [head = [], tail] = halves;
  const missing = 8 - head.length - (tail?.length ?? 0);
  if (halves.length > 2 || (tail ? missing < 1 : missing !== 0)) return null;
  const groups = [...head, ...(tail ? Array<string>(missing).fill("0") : []), ...(tail ?? [])];
  return groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g)) ? groups.map((g) => parseInt(g, 16)) : null;
}

/**
 * What to count an address as: itself for IPv4, its /64 for IPv6, which is
 * what one connection is usually given (decisions §63).
 */
function networkOf(address: string): string {
  const groups = ipv6Groups(address);
  if (!groups) return address;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return groups.slice(6).flatMap((g) => [g >> 8, g & 0xff]).join(".");
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

/**
 * The client's address (an IPv6 one as its /64), or null for a request that did not come through the
 * edge: no header, or a loopback address. From the internet it is always a
 * real address, so this never exempts a real client.
 */
export function clientAddress(req: { header(name: string): string | undefined }): string | null {
  const address = req.header("cf-connecting-ip");
  return address && !isLoopback(address) ? networkOf(address.trim()) : null;
}

/**
 * Refuse with 429 once an address exceeds `limiter`'s budget for `scope`.
 * Scopes keep budgets apart, so guessing pair codes does not also spend the
 * address's allowance for link requests.
 */
export function rateLimit(limiter: LimiterName, scope: string) {
  return createMiddleware<{ Bindings: Env }>(async (c, next) => {
    const address = clientAddress(c.req);
    if (address) {
      const { success } = await c.env[limiter].limit({ key: `${scope}:${address}` });
      if (!success) {
        throw new HTTPException(429, {
          message: "too many attempts from this address -- try again in a minute",
        });
      }
    }
    await next();
  });
}

/**
 * For every signed-in request that says whether a passphrase is right. They
 * share one budget, so a stolen token can't move from one to the next. It is
 * kept per account and address, so others behind the same address keep
 * theirs and the owner elsewhere isn't kept out. Goes after requireDevice.
 */
export const passphraseLimit = createMiddleware<{ Bindings: Env; Variables: AuthVars }>(async (c, next) => {
  const address = clientAddress(c.req);
  if (address) {
    const { success } = await c.env.UNAUTH_LIMIT.limit({ key: `passphrase:${c.var.device.userId}:${address}` });
    if (!success) throw new HTTPException(429, { message: "too many tries with the passphrase -- try again in a minute" });
  }
  await next();
});

/**
 * Refuse with 429 once an account writes more than its budget for `scope`,
 * from all its devices together. Goes after requireDevice.
 */
export function accountLimit(scope: string) {
  return createMiddleware<{ Bindings: Env; Variables: AuthVars }>(async (c, next) => {
    const { success } = await c.env.ACCOUNT_LIMIT.limit({ key: `${scope}:${c.var.device.userId}` });
    if (!success) throw new HTTPException(429, { message: "too many at once for this account -- try again in a minute" });
    await next();
  });
}

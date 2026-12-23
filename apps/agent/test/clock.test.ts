/** Clips carry the copying device's own time, so a wrong clock has to be noticed. */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiClient } from "@clipsync/client";
import { clockWarning } from "@clipsync/client/clock";
import { Daemon } from "../src/daemon";

const MIN = 60_000;
const NOON = Date.UTC(2026, 11, 23, 12);

beforeEach(() => void vi.useFakeTimers({ now: NOON, toFake: ["Date"] }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A client whose server's clock says `serverTime`, answering after `takes` ms here. */
function client(serverTime: number | null, takes = 0, status = 200) {
  return new ApiClient("https://example.org", "test-token", async () => {
    vi.setSystemTime(Date.now() + takes);
    const headers = serverTime === null ? undefined : { date: new Date(serverTime).toUTCString() };
    return new Response("{}", { status, headers });
  });
}
const offset = async (api: ApiClient) => {
  await api.me().catch(() => {});
  return api.clockOffsetMs;
};

it("measures this clock against the server's", async () => {
  expect(await offset(client(NOON))).toBe(0);
  expect(await offset(client(NOON + 14 * MIN))).toBe(-14 * MIN);
});

it("measures it from a refusal too", async () => {
  expect(await offset(client(NOON + 14 * MIN, 0, 401))).toBe(-14 * MIN);
});

it("allows for the header having no fractions of a second", async () => {
  vi.setSystemTime(NOON + 900);
  expect(await offset(client(NOON))).toBe(0);
});

it("doesn't take a slow answer, or a sleep in the middle of one, for a wrong clock", async () => {
  expect(await offset(client(NOON + 1000, 60 * MIN))).toBe(0);
});

it("knows nothing when the server doesn't say", async () => {
  expect(await offset(client(null))).toBeNull();
});

it("warns only when two such clocks could be ten minutes apart", () => {
  expect(clockWarning(null)).toBeNull();
  expect(clockWarning(-4 * MIN)).toBeNull();
  expect(clockWarning(4 * MIN)).toBeNull();
  expect(clockWarning(-14 * MIN)).toMatch(/^This device's clock is 14 minutes slow.*other devices/);
  expect(clockWarning(3 * 60 * MIN)).toMatch(/^This device's clock is 3 hours fast.*may ignore/);
});

it("tells an agent's log once, and again when it is put right", async () => {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args) => void lines.push(args.join(" ")));
  const daemon = new Daemon({ baseUrl: "http://127.0.0.1:1", deviceId: "me", token: "test-token" } as never) as any;
  const connect = (offsetMs: number | null) => {
    daemon.api.clockOffsetMs = offsetMs;
    daemon.connectedBefore = false;
    daemon.handleMessage({ type: "ready", deviceId: "me", connected: [] });
  };
  const about = () => lines.filter((l) => l.includes("clock"));
  connect(0);
  expect(about()).toEqual([]);
  connect(-14 * MIN);
  connect(-14 * MIN);
  connect(null); // a server that doesn't say has not said it's right
  expect(about()).toHaveLength(1);
  expect(about()[0]).toContain("14 minutes slow");
  connect(0);
  expect(about()).toHaveLength(2);
  expect(about()[1]).toContain("right again");
});

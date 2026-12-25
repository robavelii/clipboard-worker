/** The connection every client listens on: noticed when it dies, and left alone once it is done with. */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiRequestError, type ApiClient } from "@clipsync/client";
import { stayConnected, type LiveStatus } from "@clipsync/client/live";
import { PING_FRAME, REVOKED_CLOSE_CODE, type ServerMessage } from "@clipsync/protocol";

/** A socket whose other end is played by the test. */
class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  constructor(readonly url: string) {
    super();
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  /** As a real one on a dead network: no `close` event comes of it. */
  close() {
    this.closed = true;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  hear(message: object) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
  end(code = 1006) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
}

let statuses: LiveStatus[];
let heard: ServerMessage[];
let live: { stop(): void } | null;
const sockets = () => FakeSocket.all;
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);

async function connect(syncUrl: ApiClient["syncUrl"] = async () => "ws://test") {
  live = stayConnected({ syncUrl }, { onMessage: (m) => heard.push(m), onStatus: (s) => statuses.push(s) });
  await seconds(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  FakeSocket.all = [];
  statuses = [];
  heard = [];
  live = null;
});
afterEach(() => {
  live?.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("replaces a socket that went silent, within a minute", async () => {
  await connect();
  sockets()[0]!.open();
  await seconds(45);
  expect(sockets()[0]!.sent).toEqual([PING_FRAME]);
  expect(sockets()).toHaveLength(2);
  expect(sockets()[0]!.closed).toBe(true);
  sockets()[1]!.open();
  expect(statuses).toEqual(["connecting", "online", "offline", "connecting", "online"]);
});

it("keeps one that answers", async () => {
  await connect();
  const [ws] = sockets();
  ws!.open();
  for (let i = 1; i <= 10; i++) {
    await seconds(30);
    expect(ws!.sent).toHaveLength(i);
    ws!.hear({ type: "pong" });
  }
  await seconds(20);
  expect(sockets()).toHaveLength(1);
  expect(heard).toEqual([]);
});

it("counts any message as an answer", async () => {
  await connect();
  sockets()[0]!.open();
  await seconds(31);
  sockets()[0]!.hear({ type: "ready", connected: [] });
  await seconds(20);
  expect(sockets()).toHaveLength(1);
  expect(heard).toEqual([{ type: "ready", connected: [] }]);
});

it("ignores what a replaced socket still says, and when it closes", async () => {
  await connect();
  sockets()[0]!.open();
  await seconds(45);
  sockets()[1]!.open();
  sockets()[0]!.hear({ type: "ready", connected: ["ghost"] });
  sockets()[0]!.end();
  await seconds(20);
  expect(heard).toEqual([]);
  expect(sockets()).toHaveLength(2);
  expect(statuses.at(-1)).toBe("online");
});

it("gives up on one that never opens", async () => {
  await connect();
  await seconds(40);
  expect(sockets().length).toBeGreaterThan(1);
  expect(sockets()[0]!.closed).toBe(true);
});

it("gives up on a ticket that never comes", async () => {
  let asked = 0;
  await connect((signal) => {
    asked++;
    return new Promise((_, fail) => signal?.addEventListener("abort", () => fail(new Error("timed out"))));
  });
  await seconds(40);
  expect(asked).toBeGreaterThan(1);
  expect(sockets()).toHaveLength(0);
});

it("opens nothing when stopped before its ticket arrives", async () => {
  let ticket!: (url: string) => void;
  await connect(() => new Promise((done) => (ticket = done)));
  live!.stop();
  ticket("ws://test");
  await seconds(60);
  expect(sockets()).toHaveLength(0);
  expect(statuses).toEqual(["connecting"]);
});

it("waits longer after each failure, and starts over once connected", async () => {
  await connect();
  sockets()[0]!.end();
  await seconds(1);
  expect(sockets()).toHaveLength(2);
  sockets()[1]!.end();
  await seconds(1);
  expect(sockets()).toHaveLength(2);
  await seconds(1);
  expect(sockets()).toHaveLength(3);
  sockets()[2]!.open();
  sockets()[2]!.end();
  await seconds(1);
  expect(sockets()).toHaveLength(4);
});

it.each([
  ["a message", (ws: FakeSocket) => ws.hear({ type: "revoked" })],
  ["the close code", (ws: FakeSocket) => ws.end(REVOKED_CLOSE_CODE)],
])("stops for good when revoked, told by %s", async (_, tell) => {
  await connect();
  sockets()[0]!.open();
  tell(sockets()[0]!);
  await seconds(120);
  expect(statuses).toEqual(["connecting", "online", "revoked"]);
  expect(sockets()).toHaveLength(1);
});

it("stops for good when the ticket is refused with 401", async () => {
  await connect(async () => {
    throw new ApiRequestError(401, "unauthorized", "no such device");
  });
  await seconds(120);
  expect(statuses).toEqual(["connecting", "revoked"]);
});

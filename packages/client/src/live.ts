/**
 * The live connection every client listens on, kept up until it is stopped.
 *
 * A connection can die without a word: after a sleep or a change of network
 * neither end is told, no `close` comes, and nothing more arrives. So a ping
 * that brings nothing back within a few seconds ends the socket here, and a
 * new one is opened without waiting for the old one to close.
 *
 * Tickets are single-use, so every attempt asks for a fresh one.
 */

import { PING_FRAME, REVOKED_CLOSE_CODE, type ServerMessage } from "@clipsync/protocol";
import { ApiRequestError, type ApiClient } from "./index";

const PING_INTERVAL_MS = 30_000;
/** How long a ping may go without an answer. */
const PONG_WAIT_MS = 10_000;
/** How long the ticket, and then the connection, may each take. */
const OPEN_WAIT_MS = 15_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/**
 * `revoked` is terminal: the server has cut this device off, and reconnecting
 * would only spin on a token that no longer works.
 */
export type LiveStatus = "connecting" | "online" | "offline" | "revoked";

export interface LiveHandlers {
  /** Everything the server sends, except pongs and `revoked`, which is a status. */
  onMessage(message: ServerMessage): void;
  onStatus?(status: LiveStatus): void;
  /** Why an attempt failed before there was a socket. */
  onError?(error: unknown): void;
}

export function stayConnected(api: Pick<ApiClient, "syncUrl">, handlers: LiveHandlers): { stop(): void } {
  let stopped = false;
  let delay = RECONNECT_MIN_MS;
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** Lets go of the current socket: its timers end and nothing more is heard from it. */
  let drop: (reason: string) => void = () => {};

  const stop = (reason: string) => {
    stopped = true;
    clearTimeout(retry);
    drop(reason);
  };

  const revoked = () => {
    if (stopped) return;
    stop("revoked");
    handlers.onStatus?.("revoked");
  };

  const lost = () => {
    if (stopped) return;
    handlers.onStatus?.("offline");
    retry = setTimeout(() => void connect(), delay);
    delay = Math.min(delay * 2, RECONNECT_MAX_MS);
  };

  const connect = async () => {
    handlers.onStatus?.("connecting");
    const asking = new AbortController();
    const patience = setTimeout(() => asking.abort(new Error("the server did not answer")), OPEN_WAIT_MS);
    try {
      const url = await api.syncUrl(asking.signal);
      // Stopped while the ticket was on its way: nobody is left to close it.
      if (!stopped) listen(new WebSocket(url));
    } catch (err) {
      if (stopped) return;
      // Asking for a ticket answers 401 once the token is revoked.
      if (err instanceof ApiRequestError && err.status === 401) return revoked();
      handlers.onError?.(err);
      lost();
    } finally {
      clearTimeout(patience);
    }
  };

  const listen = (ws: WebSocket) => {
    const ears = new AbortController();
    const { signal } = ears;
    let pings: ReturnType<typeof setInterval> | undefined;
    let patience: ReturnType<typeof setTimeout> | undefined;

    drop = (reason) => {
      ears.abort();
      clearInterval(pings);
      clearTimeout(patience);
      ws.close(1000, reason);
      drop = () => {};
    };
    const giveUpAfter = (ms: number) => {
      clearTimeout(patience);
      patience = setTimeout(() => {
        drop("no answer");
        lost();
      }, ms);
    };
    giveUpAfter(OPEN_WAIT_MS);

    ws.addEventListener("open", () => {
      clearTimeout(patience);
      delay = RECONNECT_MIN_MS;
      handlers.onStatus?.("online");
      pings = setInterval(() => {
        ws.send(PING_FRAME);
        giveUpAfter(PONG_WAIT_MS);
      }, PING_INTERVAL_MS);
    }, { signal });

    ws.addEventListener("message", (event) => {
      clearTimeout(patience);
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data as string) as ServerMessage;
      } catch {
        return;
      }
      if (message.type === "pong") return;
      if (message.type === "revoked") return revoked();
      handlers.onMessage(message);
    }, { signal });

    // `close` follows every `error`, so there is nothing to do for that one.
    ws.addEventListener("close", (event) => {
      drop("closed");
      if (event.code === REVOKED_CLOSE_CODE) revoked();
      else lost();
    }, { signal });
  };

  void connect();
  return { stop: () => stop("shutdown") };
}

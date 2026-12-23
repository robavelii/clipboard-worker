/**
 * Live sync for the browser and the tray panel (see `stayConnected`).
 * Presence is derived from the `ready` frame plus subsequent
 * connect/disconnect events rather than polled.
 */

import { useEffect, useRef, useState } from "react";
import type { SyncEvent } from "@clipsync/protocol";
import type { ApiClient } from "@clipsync/client";
import { stayConnected, type LiveStatus } from "@clipsync/client/live";

export type SyncStatus = LiveStatus;

export function useSync(
  api: ApiClient | null,
  onEvent: (event: SyncEvent) => void,
): { status: SyncStatus; connected: string[]; clockOffsetMs: number | null } {
  const [status, setStatus] = useState<SyncStatus>("connecting");
  const [connected, setConnected] = useState<string[]>([]);
  const [clockOffsetMs, setClockOffsetMs] = useState<number | null>(null);

  // Kept in a ref so reconnects never re-subscribe with a stale closure.
  const handler = useRef(onEvent);
  handler.current = onEvent;

  useEffect(() => {
    if (!api) return;
    const live = stayConnected(api, {
      onStatus: setStatus,
      onMessage: (msg) => {
        if (msg.type === "pong" || msg.type === "revoked") return;
        if (msg.type === "ready") {
          setConnected(msg.connected);
          // Fresh: asking for this connection's ticket has just measured it.
          setClockOffsetMs(api.clockOffsetMs);
          return;
        }
        if (msg.type === "device.connected") {
          setConnected((prev) =>
            prev.includes(msg.deviceId) ? prev : [...prev, msg.deviceId],
          );
        }
        if (msg.type === "device.disconnected") {
          setConnected((prev) => prev.filter((id) => id !== msg.deviceId));
        }
        handler.current(msg);
      },
    });
    return () => live.stop();
  }, [api]);

  return { status, connected, clockOffsetMs };
}

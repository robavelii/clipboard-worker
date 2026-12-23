/**
 * Approval screen for `clipsync link`.
 *
 * Reached at /link#<linkId>.<publicKey>.<secret>. All of it rides in the
 * fragment, which browsers never send to the server -- so the key this page
 * seals to is the one that came off the QR, not one the server chose, and the
 * secret shows the other device that its link was read.
 */

import { useEffect, useState } from "react";
import { approveLink, inspectLink, parseLinkUrl, type DeviceLink } from "@clipsync/client/link";
import { fingerprint } from "@clipsync/crypto";
import type { LinkStatusResponse } from "@clipsync/protocol";

type State =
  | { phase: "loading" }
  | { phase: "ready"; status: LinkStatusResponse; code: string }
  | { phase: "approving" }
  | { phase: "done"; deviceName: string }
  | { phase: "error"; message: string };

export function LinkApproval({
  link,
  token,
  vaultKey,
  onClose,
}: {
  link: DeviceLink | "incomplete";
  token: string;
  /** Sealed to the joining device. It never learns the passphrase. */
  vaultKey: string;
  onClose: () => void;
}) {
  const [state, setState] = useState<State>({ phase: "loading" });

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (link === "incomplete") {
          throw new Error("Part of that link is missing. Copy all of it from the other device, or scan its QR code.");
        }
        const status = await inspectLink("", token, link.linkId);
        // Refuse before showing anything if the server returned a different
        // key than the one that arrived out of band.
        if (status.publicKey !== link.publicKey) {
          throw new Error(
            "The key this server returned does not match the one in your link. " +
              "Do not approve: this is what a tampered link looks like.",
          );
        }
        const code = await fingerprint(link.publicKey, link.secret);
        if (!cancelled) setState({ phase: "ready", status, code });
      } catch (err) {
        if (!cancelled) {
          setState({
            phase: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [link, token]);

  async function approve() {
    if (link === "incomplete") return;
    setState({ phase: "approving" });
    try {
      const { deviceName } = await approveLink(
        "",
        token,
        link,
        vaultKey,
      );
      setState({ phase: "done", deviceName });
    } catch (err) {
      setState({
        phase: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (state.phase === "loading") {
    return (
      <div className="card">
        <h1>Checking request…</h1>
      </div>
    );
  }

  if (state.phase === "error") {
    return (
      <div className="card">
        <h1>Cannot approve</h1>
        <p className="error">{state.message}</p>
        <button type="button" onClick={onClose}>Back</button>
      </div>
    );
  }

  if (state.phase === "done") {
    return (
      <div className="card">
        <h1>Approved</h1>
        <p className="muted">
          “{state.deviceName}” is set up and can start syncing. Nobody typed
          the passphrase on it, and it never learned one.
        </p>
        <button type="button" onClick={onClose}>Done</button>
      </div>
    );
  }

  if (state.phase === "approving") {
    return (
      <div className="card">
        <h1>Approving…</h1>
        <p className="muted">Sealing your vault key to that device.</p>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>Approve this device?</h1>

      <dl className="kv">
        <dt>Name</dt>
        <dd>{state.status.deviceName}</dd>
        <dt>Platform</dt>
        <dd>{state.status.platform}</dd>
      </dl>

      <p className="muted">The name is only what that device calls itself. Its screen must show this code:</p>
      <p className="fingerprint">{state.code}</p>

      <div className="notice">
        <p className="small">
          Approve only a device that is in front of you. If someone sent you this link, cancel: approving
          lets that device read your whole clipboard history.
        </p>
      </div>

      <p className="muted small">
        Approving sends that device your vault key, encrypted so only it can
        read it. It never learns your passphrase. If the codes differ, do not
        approve.
      </p>

      <button type="button" className="primary" onClick={() => void approve()}>Approve</button>
      <button type="button" className="link" onClick={onClose}>
        Cancel
      </button>
    </div>
  );
}

/** The link in the current location; null when this is not one at all. */
export function readLinkFromLocation(): DeviceLink | "incomplete" | null {
  const { pathname, hash, href } = window.location;
  if (pathname !== "/link" || hash.length < 2) return null;
  return parseLinkUrl(href) ?? "incomplete";
}

/**
 * Client half of the device-linking handshake.
 *
 * Shared by both sides so the joining device and the approving device cannot
 * drift in how they build and verify the transcript.
 */

import {
  createLinkKeypair,
  createLinkSecret,
  fingerprint,
  LINK_SECRET_PATTERN,
  openFromDevice,
  sealToDevice,
  type LinkKeypair,
} from "@clipsync/crypto";
import type {
  Credentials,
  LinkClaimResponse,
  LinkRequestResponse,
  LinkStatusResponse,
  Platform,
} from "@clipsync/protocol";

/** Poll interval while waiting for a human to approve. */
const POLL_MS = 2000;

/**
 * An API path against `baseUrl`, or the bare path when `baseUrl` is "" -- the
 * web UI, which is served from the Worker's own origin. `new URL(path, "")`
 * throws, which is how approving a link from the web UI used to fail.
 */
function endpoint(baseUrl: string, path: string): string {
  return baseUrl ? new URL(path, baseUrl).toString() : path;
}

export interface PendingLink {
  keypair: LinkKeypair;
  /** In the QR and nowhere else: an approval has to be sealed with it. */
  secret: string;
  linkId: string;
  pickupToken: string;
  expiresAt: number;
  /** The URL encoded into the QR. Carries the public key and the secret out of band. */
  url: string;
  /** Shown on both devices so a human can confirm they match. */
  fingerprint: string;
}

/** What a link URL says about the device that made it. */
export interface DeviceLink {
  linkId: string;
  publicKey: string;
  /** null from a device whose release predates it (decisions §57). */
  secret: string | null;
}

/** Raw P-256 point, base64url. */
const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{87}$/;

/**
 * The public key and the secret travel inside the URL fragment. A fragment is
 * never sent to the server by a browser, so even when this link is opened in
 * the web UI both reach the approving page without the server seeing them.
 */
export function buildLinkUrl(baseUrl: string, linkId: string, publicKey: string, secret: string): string {
  const url = new URL("/link", baseUrl);
  url.hash = [linkId, publicKey, secret].join(".");
  return url.toString();
}

/** null for anything but a whole link: one cut short must not pass for an older device's. */
export function parseLinkUrl(input: string): DeviceLink | null {
  let hash: string;
  try {
    hash = new URL(input.trim()).hash.replace(/^#/, "");
  } catch {
    return null;
  }
  const [linkId, publicKey, secret = null, ...rest] = hash.split(".");
  if (!linkId || !publicKey || !PUBLIC_KEY_PATTERN.test(publicKey) || rest.length) return null;
  if (secret !== null && !LINK_SECRET_PATTERN.test(secret)) return null;
  return { linkId, publicKey, secret };
}

/** Joining device: publish a public key and describe how to approve it. */
export async function beginLink(
  baseUrl: string,
  deviceName: string,
  platform: Platform,
): Promise<PendingLink> {
  const keypair = await createLinkKeypair();
  const secret = createLinkSecret();

  const res = await fetch(endpoint(baseUrl, "/api/link/request"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      publicKey: keypair.publicKey,
      deviceName,
      platform,
    }),
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new Error(body?.message ?? `link request failed (${res.status})`);
  }

  const { linkId, pickupToken, expiresAt } =
    (await res.json()) as LinkRequestResponse;

  return {
    keypair,
    secret,
    linkId,
    pickupToken,
    expiresAt,
    url: buildLinkUrl(baseUrl, linkId, keypair.publicKey, secret),
    fingerprint: await fingerprint(keypair.publicKey, secret),
  };
}

/**
 * Joining device: wait for approval, then open the sealed secret.
 *
 * Returns the credentials *and* the vault key. The vault key alone is enough
 * to read and write clips, so this device never learns the passphrase that
 * guards the account.
 */
export async function awaitApproval(
  baseUrl: string,
  pending: PendingLink,
  onTick?: (secondsLeft: number) => void,
): Promise<{ credentials: Credentials; vaultKey: string }> {
  for (;;) {
    if (Date.now() > pending.expiresAt) {
      throw new Error("link request expired -- run `clipsync link` again");
    }

    const res = await fetch(
      endpoint(baseUrl, `/api/link/${pending.linkId}/claim`),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pickupToken: pending.pickupToken }),
      },
    );

    if (res.status === 202) {
      onTick?.(Math.max(0, Math.round((pending.expiresAt - Date.now()) / 1000)));
      await new Promise((r) => setTimeout(r, POLL_MS));
      continue;
    }

    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { message?: string } | null;
      throw new Error(body?.message ?? `claim failed (${res.status})`);
    }

    const result = (await res.json()) as LinkClaimResponse;
    if (result.status !== "approved") {
      await new Promise((r) => setTimeout(r, POLL_MS));
      continue;
    }

    const vaultKey = await openFromDevice(
      pending.keypair,
      result.approverPublicKey,
      result.wrappedSecret,
      pending.secret,
    );

    return { credentials: result.credentials, vaultKey };
  }
}

/** Approving device: read back the request so a human can check it. */
export async function inspectLink(
  baseUrl: string,
  token: string,
  linkId: string,
): Promise<LinkStatusResponse> {
  const res = await fetch(endpoint(baseUrl, `/api/link/${linkId}`), {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new Error(body?.message ?? `cannot read link request (${res.status})`);
  }
  return (await res.json()) as LinkStatusResponse;
}

/**
 * Approving device: seal the vault key to the joining device.
 *
 * The vault key rather than the passphrase, so a linked device can read the
 * clipboard without gaining the ability to change the passphrase.
 *
 * `link` is what arrived out of band. Its public key is compared against what
 * the server returned, which is what defeats a server that tries to substitute
 * its own key. Its secret shows the joining device who approved it.
 */
export async function approveLink(
  baseUrl: string,
  token: string,
  { linkId, publicKey, secret }: DeviceLink,
  vaultKey: string,
): Promise<{ deviceName: string }> {
  const status = await inspectLink(baseUrl, token, linkId);

  if (status.publicKey !== publicKey) {
    throw new Error(
      "the key the server returned does not match the one you scanned -- refusing to approve",
    );
  }

  const { envelope, approverPublicKey } = await sealToDevice(
    publicKey,
    vaultKey,
    secret,
  );

  const res = await fetch(endpoint(baseUrl, `/api/link/${linkId}/approve`), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ approverPublicKey, wrappedSecret: envelope }),
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new Error(body?.message ?? `approval failed (${res.status})`);
  }

  return (await res.json()) as { deviceName: string };
}

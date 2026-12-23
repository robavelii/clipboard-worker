/**
 * Linking with a secret in the link (decisions §57), driven by the client the
 * apps use.
 */
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateVaultKey, sealToDevice } from "@clipsync/crypto";
import { approveLink, awaitApproval, beginLink, buildLinkUrl, parseLinkUrl } from "@clipsync/client/link";
import type { Credentials } from "@clipsync/protocol";
import { sha256 } from "../src/ids";
import { api, bootstrap } from "./helpers";

const BASE = "https://clip.test";

beforeEach(() => {
  vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) => SELF.fetch(input, init));
});
afterEach(() => vi.unstubAllGlobals());

describe("a link's secret", () => {
  it("goes from the joining device to the approving one, and never to the server", async () => {
    const owner = await bootstrap();
    const sent: string[] = [];
    vi.stubGlobal("fetch", (input: RequestInfo, init?: RequestInit) => {
      sent.push(String(input), String(init?.body ?? ""));
      return SELF.fetch(input, init);
    });
    const vaultKey = generateVaultKey();
    const pending = await beginLink(BASE, "laptop", "linux");
    const link = parseLinkUrl(pending.url)!;
    expect(link).toMatchObject({ linkId: pending.linkId, publicKey: pending.keypair.publicKey });
    expect(link.secret).toMatch(/^[A-Za-z0-9_-]{22}$/);

    await approveLink(BASE, owner.token, link, vaultKey);
    const joined = await awaitApproval(BASE, pending);
    expect(joined.vaultKey).toBe(vaultKey);
    expect(joined.credentials.userId).toBe(owner.userId);
    expect(sent.join("\n")).not.toContain(link.secret!);
  });

  it("makes the joining device refuse an approval made without it", async () => {
    const owner = await bootstrap();
    const pending = await beginLink(BASE, "laptop", "linux");
    // Everything the server sees is enough to make this one.
    const made = await sealToDevice(pending.keypair.publicKey, generateVaultKey(), null);
    await api(`/api/link/${pending.linkId}/approve`, {
      method: "POST",
      token: owner.token,
      body: { approverPublicKey: made.approverPublicKey, wrappedSecret: made.envelope },
    });
    await expect(awaitApproval(BASE, pending)).rejects.toThrow(/link/);
  });
});

describe("a link URL", () => {
  const id = "link_abc";
  const key = `B${"Q".repeat(86)}`;
  const secret = "s".repeat(22);

  it("reads back what was put in it", () => {
    expect(parseLinkUrl(buildLinkUrl(BASE, id, key, secret))).toEqual({ linkId: id, publicKey: key, secret });
  });

  it("from an older device has no secret, and can still be approved", async () => {
    const link = parseLinkUrl(`${BASE}/link#${id}.${key}`);
    expect(link).toEqual({ linkId: id, publicKey: key, secret: null });

    const owner = await bootstrap();
    const pending = await beginLink(BASE, "old laptop", "linux");
    await approveLink(BASE, owner.token, { linkId: pending.linkId, publicKey: pending.keypair.publicKey, secret: null }, generateVaultKey());
    const claim = await api(`/api/link/${pending.linkId}/claim`, { method: "POST", body: { pickupToken: pending.pickupToken } });
    expect(((await claim.json()) as { wrappedSecret: string }).wrappedSecret).toMatch(/^l1\./);
  });

  it("cut short, or with more in it, is not one", () => {
    for (const tail of [`${key}.`, `${key}.short`, `${key}.${secret}.more`, `${key.slice(0, 40)}`, ""]) {
      expect(parseLinkUrl(`${BASE}/link#${id}.${tail}`), tail).toBeNull();
    }
    expect(parseLinkUrl("not a url")).toBeNull();
  });
});

/** Decisions §61. */
describe("an approval that is not yet collected", () => {
  const deviceCount = async (userId: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE user_id = ? AND revoked_at IS NULL").bind(userId).first<{ n: number }>())!.n;
  async function approved(owner: Credentials) {
    const pending = await beginLink(BASE, "laptop", "linux");
    await approveLink(BASE, owner.token, parseLinkUrl(pending.url)!, generateVaultKey());
    return pending;
  }

  it("has made no device, and the database holds nothing that works as a token", async () => {
    const owner = await bootstrap();
    const pending = await approved(owner);
    expect(await deviceCount(owner.userId)).toBe(1);
    const row = (await env.DB.prepare("SELECT * FROM link_requests WHERE id = ?").bind(pending.linkId).first())!;
    for (const value of Object.values(row).filter((v) => typeof v === "string")) {
      expect((await api("/api/auth/me", { token: value })).status).toBe(401);
      expect(await env.DB.prepare("SELECT 1 FROM devices WHERE token_hash = ?").bind(await sha256(value)).first()).toBeNull();
    }

    const { credentials } = await awaitApproval(BASE, pending);
    expect((await api("/api/auth/me", { token: credentials.token })).status).toBe(200);
    expect(await deviceCount(owner.userId)).toBe(2);
  });

  it("no longer stands once the device that gave it is revoked", async () => {
    const owner = await bootstrap();
    const stolen = await bootstrap("stolen");
    const pending = await approved(stolen);
    expect((await api(`/api/devices/${stolen.deviceId}`, { method: "DELETE", token: owner.token })).status).toBe(200);
    await expect(awaitApproval(BASE, pending)).rejects.toThrow(/no longer stands/);
    expect(await deviceCount(owner.userId)).toBe(1);
  });

  it("no longer stands once the vault is re-keyed", async () => {
    const owner = await bootstrap();
    const pending = await approved(owner);
    await env.DB.prepare("UPDATE users SET key_epoch = key_epoch + 1 WHERE id = ?").bind(owner.userId).run();
    await expect(awaitApproval(BASE, pending)).rejects.toThrow(/no longer stands/);
    expect(await deviceCount(owner.userId)).toBe(1);
  });
});

describe("linking on a plan with no room", () => {
  it("is refused to the approver, and the same link works once there is", async () => {
    const owner = await bootstrap();
    const [second, third] = [await bootstrap("second"), await bootstrap("third")];
    expect(third.userId).toBe(owner.userId);
    await env.DB.prepare("UPDATE users SET plan = 'free' WHERE id = ?").bind(owner.userId).run();
    const pending = await beginLink(BASE, "laptop", "linux");
    const approve = () => approveLink(BASE, owner.token, parseLinkUrl(pending.url)!, generateVaultKey());
    await expect(approve()).rejects.toThrow(/no room for another device/);

    await api(`/api/devices/${second.deviceId}`, { method: "DELETE", token: owner.token });
    await approve();
    expect((await awaitApproval(BASE, pending)).credentials.userId).toBe(owner.userId);
  });

  it("is refused to the new device when the last place went first", async () => {
    const owner = await bootstrap();
    await bootstrap("second");
    await env.DB.prepare("UPDATE users SET plan = 'free' WHERE id = ?").bind(owner.userId).run();
    const pending = await beginLink(BASE, "laptop", "linux");
    await approveLink(BASE, owner.token, parseLinkUrl(pending.url)!, generateVaultKey());
    await bootstrap("third");
    await expect(awaitApproval(BASE, pending)).rejects.toThrow(/no room for another device/);
  });
});

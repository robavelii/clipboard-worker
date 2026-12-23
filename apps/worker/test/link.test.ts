/**
 * Linking with a secret in the link (decisions §57), driven by the client the
 * apps use.
 */
import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateVaultKey, sealToDevice } from "@clipsync/crypto";
import { approveLink, awaitApproval, beginLink, buildLinkUrl, parseLinkUrl } from "@clipsync/client/link";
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

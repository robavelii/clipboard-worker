import type { ListClipsResponse } from "@clipsync/protocol";
import { beforeEach, describe, expect, it } from "vitest";
import { clientAddress } from "../src/limits";
import { ADMIN_SECRET, api, bootstrap, freshAddress, roomInTheMinute, v2Envelope } from "./helpers";

beforeEach(() => roomInTheMinute());

/** Raw P-256 point, base64url: the shape /link/request validates. */
function publicKey(n: number): string {
  return `B${String(n).padStart(4, "0")}${"A".repeat(82)}`;
}

describe("rate limits (audit O4)", () => {
  it("allows five bootstrap attempts a minute per address, then refuses", async () => {
    const ip = freshAddress();
    const attempt = () =>
      api("/api/auth/bootstrap", {
        method: "POST",
        ip,
        body: { adminSecret: "a guess", deviceName: "guesser", platform: "linux" },
      });

    for (let i = 0; i < 5; i++) expect((await attempt()).status).toBe(403);
    expect((await attempt()).status).toBe(429);

    // The right secret from that address is refused too, until the minute is up.
    const right = await api("/api/auth/bootstrap", {
      method: "POST",
      ip,
      body: { adminSecret: ADMIN_SECRET, deviceName: "owner", platform: "linux" },
    });
    expect(right.status).toBe(429);
  });

  it("keeps separate budgets per address", async () => {
    const noisy = freshAddress();
    for (let i = 0; i < 6; i++) {
      await api("/api/auth/bootstrap", {
        method: "POST",
        ip: noisy,
        body: { adminSecret: "a guess", deviceName: "guesser", platform: "linux" },
      });
    }
    const other = await api("/api/auth/bootstrap", {
      method: "POST",
      ip: freshAddress(),
      body: { adminSecret: ADMIN_SECRET, deviceName: "owner", platform: "linux" },
    });
    expect(other.status).toBe(200);
  });

  it("limits pair-code guessing", async () => {
    const ip = freshAddress();
    const guess = () =>
      api("/api/devices/pair", {
        method: "POST",
        ip,
        body: { code: "PAIR-AAAA-AAAA", deviceName: "guesser", platform: "linux" },
      });
    for (let i = 0; i < 10; i++) expect((await guess()).status).toBe(400);
    expect((await guess()).status).toBe(429);
  });

  it("does not limit requests that carry no client address (local dev)", async () => {
    for (let i = 0; i < 7; i++) {
      const res = await api("/api/auth/bootstrap", {
        method: "POST",
        body: { adminSecret: "a guess", deviceName: "guesser", platform: "linux" },
      });
      expect(res.status).toBe(403);
    }
  });

  // Local workerd fills the header in from the connection, so `wrangler dev`
  // and the e2e suite arrive as loopback. The edge never sends one.
  it("does not limit loopback addresses, as local workerd reports them", async () => {
    for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      for (let i = 0; i < 7; i++) {
        const res = await api("/api/auth/bootstrap", {
          method: "POST",
          ip,
          body: { adminSecret: "a guess", deviceName: "guesser", platform: "linux" },
        });
        expect(res.status).toBe(403);
      }
    }
  });

  it("still limits an address that merely starts like loopback", async () => {
    // Limiter state outlives the test, so the address is new each run.
    const ip = `127.0.0.1.${Date.now()}`;
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await api("/api/auth/bootstrap", {
        method: "POST",
        ip,
        body: { adminSecret: "a guess", deviceName: "guesser", platform: "linux" },
      });
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
  });
});

/** Decisions §63. */
describe("an IPv6 client", () => {
  const guess = (ip: string) =>
    api("/api/devices/pair", { method: "POST", ip, body: { code: "PAIR-AAAA-AAAA", deviceName: "guesser", platform: "linux" } });
  const group = () => Math.floor(Math.random() * 0xffff).toString(16);

  it("has one budget for its whole /64, however the address is written", async () => {
    const net = `2001:db8:${group()}:${group()}`;
    for (let i = 0; i < 10; i++) expect((await guess(`${net}::${i + 1}`)).status).toBe(400);
    expect((await guess(`${net}::ffff`)).status).toBe(429);
    expect((await guess(`${net}:1:2:3:4`)).status).toBe(429);
  });

  it("does not share it with the next /64", async () => {
    const net = `2001:db8:${group()}`;
    for (let i = 0; i < 11; i++) await guess(`${net}:1::${i + 1}`);
    expect((await guess(`${net}:2::1`)).status).toBe(400);
  });

  it("is an IPv4 client when that is what the address holds", () => {
    const at = (address: string) => clientAddress({ header: () => address });
    expect(at("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(at("203.0.113.9")).toBe("203.0.113.9");
    expect(at("2001:db8::1")).toBe(at("2001:0DB8:0:0:ffff::2"));
    expect(at("2001:db8::1")).not.toBe(at("2001:db8:0:1::1"));
    expect(at("::1")).toBeNull();
  });
});

describe("what a signed-in device may write", () => {
  const clip = (token: string, deviceId: string, contentHash: string) =>
    api("/api/clips", {
      method: "POST",
      token,
      body: { type: "text", envelope: v2Envelope(deviceId), contentHash, size: 1, keyEpoch: 0 },
    });

  it("holds no content hash longer than one can be", async () => {
    const { token, deviceId } = await bootstrap();
    expect((await clip(token, deviceId, "h".repeat(129))).status).toBe(400);
    expect((await clip(token, deviceId, "h".repeat(128))).status).toBe(200);
    const { clips } = (await (await api("/api/clips", { token })).json()) as ListClipsResponse;
    const reencrypt = await api("/api/clips/reencrypt", {
      method: "POST",
      token,
      body: { items: [{ id: clips[0]!.id, fromEpoch: 0, envelope: v2Envelope(deviceId), contentHash: "h".repeat(129) }] },
    });
    expect(reencrypt.status).toBe(400);
  });

  it("stops at 120 a minute for the account, and only for that kind of write", async () => {
    const { token, deviceId } = await bootstrap();
    const statuses: number[] = [];
    // The limiter's minute may turn over on the way, once.
    while (!statuses.includes(429) && statuses.length < 250) {
      const some = await Promise.all(Array.from({ length: 10 }, () => clip(token, deviceId, "again")));
      statuses.push(...some.map((r) => r.status));
    }
    expect(statuses).toContain(429);
    expect(statuses.filter((s) => s === 200).length).toBeGreaterThanOrEqual(120);
    expect((await api("/api/sync/ticket", { method: "POST", token })).status).toBe(200);
    expect((await api("/api/clips", { token })).status).toBe(200);
  }, 30_000);
});

describe("pending link requests (audit O4)", () => {
  const request = (ip: string, n: number) =>
    api("/api/link/request", {
      method: "POST",
      ip,
      body: { publicKey: publicKey(n), deviceName: `joiner-${n}`, platform: "linux" },
    });

  it("caps pending requests per address, not globally", async () => {
    const flooder = freshAddress();
    for (let i = 0; i < 3; i++) expect((await request(flooder, i)).status).toBe(200);
    expect((await request(flooder, 3)).status).toBe(429);

    // Before, 20 anonymous requests blocked `clipsync link` for everyone.
    expect((await request(freshAddress(), 4)).status).toBe(200);
  });
});

describe("invite proofs at rest (audit O9)", () => {
  const SEALED = "i1.aXYtaXYtaXYtaXY.c2VhbGVk";
  const PROOF = "cHJvb2YtcHJvb2YtcHJvb2YtcHJvb2YtcHJvb2YtcHJ";

  it("stores something other than what the claimant presents", async () => {
    const device = await bootstrap();
    const created = await api("/api/invites", {
      method: "POST",
      token: device.token,
      body: { sealedVaultKey: SEALED, proofHash: PROOF },
    });
    expect(created.status).toBe(200);
    const { inviteId } = (await created.json()) as { inviteId: string };

    const { env } = await import("cloudflare:workers");
    const row = await env.DB.prepare("SELECT proof_hash FROM invites WHERE id = ?")
      .bind(inviteId)
      .first<{ proof_hash: string }>();
    expect(row?.proof_hash).toBeTruthy();
    expect(row?.proof_hash).not.toBe(PROOF);

    // Someone who can read the table cannot claim with what they read...
    const withStored = await api(`/api/invites/${inviteId}/claim`, {
      method: "POST",
      body: { proof: row!.proof_hash, deviceName: "reader", platform: "other" },
    });
    expect(withStored.status).toBe(404);

    // ...while the scanning device, which presents the proof, still can.
    const scanned = await api(`/api/invites/${inviteId}/claim`, {
      method: "POST",
      body: { proof: PROOF, deviceName: "phone", platform: "other" },
    });
    expect(scanned.status).toBe(200);
  });
});

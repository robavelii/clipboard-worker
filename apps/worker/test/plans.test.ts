/**
 * Per-account plans (decisions §44): each limit a plan sets, enforced at the
 * place it applies, with the Worker's own budgets still the outer guard. An
 * account is moved to a plan the way an operator would, with an UPDATE.
 */

import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { BlobUsageResponse, Clip, Credentials, PairCodeResponse } from "@clipsync/protocol";
import { TRIM_EVERY } from "../src/history";
import { api, bootstrap, v2Envelope } from "./helpers";

const MiB = 1024 * 1024;
const month = new Date().toISOString().slice(0, 7);

async function onPlan(who: Credentials, plan: string): Promise<void> {
  await env.DB.prepare("UPDATE users SET plan = ? WHERE id = ?").bind(plan, who.userId).run();
}

async function pairDevice(who: Credentials, name: string): Promise<Response> {
  const { code } = (await (await api("/api/devices/pair-code", { method: "POST", token: who.token })).json()) as PairCodeResponse;
  return api("/api/devices/pair", { method: "POST", body: { code, deviceName: name, platform: "linux" } });
}

async function reserve(who: Credentials, bytes: number): Promise<Response> {
  return api("/api/blobs", { method: "POST", token: who.token, body: { chunks: Math.ceil(bytes / MiB), bytes } });
}

async function fileClip(who: Credentials, type: "image" | "file", sizes: number[]): Promise<Response> {
  const res = await reserve(who, sizes.reduce((a, b) => a + b, 0));
  expect(res.status).toBe(200);
  const { id: blobId } = (await res.json()) as { id: string };
  for (const [i, size] of sizes.entries()) {
    expect((await api(`/api/blobs/${blobId}/${i}`, { method: "PUT", token: who.token, raw: new Uint8Array(size) })).status).toBe(200);
  }
  return api("/api/clips", {
    method: "POST",
    token: who.token,
    body: { type, envelope: v2Envelope(who.deviceId, type), contentHash: `f-${Math.random()}`, size: 1, keyEpoch: 0, blobId },
  });
}

async function accountUsage(who: Credentials) {
  return ((await (await api("/api/blobs/usage", { token: who.token })).json()) as BlobUsageResponse).account!;
}

describe("plans", () => {
  it("leaves existing accounts unlimited", async () => {
    const owner = await bootstrap("owner");
    expect(await accountUsage(owner)).toMatchObject({ plan: "unlimited", storageBytes: null, classABudget: null });
  });

  it("caps devices, and frees a place when one is revoked", async () => {
    const owner = await bootstrap("owner");
    await onPlan(owner, "free");
    expect((await pairDevice(owner, "second")).status).toBe(200);
    const third = (await (await pairDevice(owner, "third")).json()) as Credentials;

    const fourth = await pairDevice(owner, "fourth");
    expect(fourth.status).toBe(403);
    expect(((await fourth.json()) as { message: string }).message).toMatch(/no room for another device/);

    expect((await api(`/api/devices/${third.deviceId}`, { method: "DELETE", token: owner.token })).status).toBe(200);
    expect((await pairDevice(owner, "fourth")).status).toBe(200);
  });

  it("keeps clips for the plan's days, and syncs images but not other files", async () => {
    const owner = await bootstrap("owner");
    await onPlan(owner, "free");
    const text = await api("/api/clips", {
      method: "POST",
      token: owner.token,
      body: { type: "text", envelope: v2Envelope(owner.deviceId), contentHash: "t", size: 1, keyEpoch: 0 },
    });
    const { id } = (await text.json()) as { id: string };
    const clip = (await (await api(`/api/clips/${id}`, { token: owner.token })).json()) as Clip;
    expect((clip.expiresAt! - clip.createdAt) / 86_400_000).toBe(7);

    expect((await fileClip(owner, "image", [100])).status).toBe(200);
    const file = await fileClip(owner, "file", [100]);
    expect(file.status).toBe(403);
  });

  it("caps pins on a plan that sets one, and never refuses an unpin or a repeat", async () => {
    const owner = await bootstrap("owner");
    await onPlan(owner, "free");
    await env.DB.prepare("UPDATE plans SET max_pins = 2 WHERE name = 'free'").run();
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const res = await api("/api/clips", {
        method: "POST",
        token: owner.token,
        body: { type: "text", envelope: v2Envelope(owner.deviceId), contentHash: `pin-${n}`, size: 1, keyEpoch: 0 },
      });
      ids.push(((await res.json()) as { id: string }).id);
    }
    const pin = (id: string, pinned = true) => api(`/api/clips/${id}/pin`, { method: "POST", token: owner.token, body: { pinned } });

    expect((await pin(ids[0]!)).status).toBe(200);
    expect((await pin(ids[1]!)).status).toBe(200);
    expect((await pin(ids[1]!)).status).toBe(200); // already pinned
    const third = await pin(ids[2]!);
    expect(third.status).toBe(403);
    expect(((await third.json()) as { message: string }).message).toMatch(/keeps 2 pinned clips/);
    expect(((await (await api(`/api/clips/${ids[2]}`, { token: owner.token })).json()) as Clip).pinned).toBe(false);

    expect((await pin(ids[0]!, false)).status).toBe(200);
    expect((await pin(ids[2]!)).status).toBe(200);
    expect((await pin("clip_missing")).status).toBe(404);

    const plan = (await (await api("/api/account/plan", { token: owner.token })).json()) as { maxPins: number; pins: number };
    expect(plan).toMatchObject({ maxPins: 2, pins: 2 });
  });

  it("refuses a file at reservation, before the upload, when the client says what it is for", async () => {
    const owner = await bootstrap("owner");
    await onPlan(owner, "free");
    const asFile = await api("/api/blobs", { method: "POST", token: owner.token, body: { chunks: 1, bytes: 100, type: "file" } });
    expect(asFile.status).toBe(403);
    const asImage = await api("/api/blobs", { method: "POST", token: owner.token, body: { chunks: 1, bytes: 100, type: "image" } });
    expect(asImage.status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM blobs").first<{ n: number }>()).toEqual({ n: 1 });
  });

  it("holds an account to its storage quota, evicting only its own files", async () => {
    const owner = await bootstrap("owner");
    await onPlan(owner, "free");
    await env.DB.prepare("UPDATE plans SET storage_bytes = ? WHERE name = 'free'").bind(1.5 * MiB).run();

    expect((await reserve(owner, 2 * MiB)).status).toBe(429);
    const first = (await (await fileClip(owner, "image", [MiB])).json()) as { id: string };
    // Another MiB fits only once the first image goes.
    expect((await fileClip(owner, "image", [MiB])).status).toBe(200);
    expect((await api(`/api/clips/${first.id}`, { token: owner.token })).status).toBe(404);
    expect((await accountUsage(owner)).storedBytes).toBe(MiB);
  });

  it("counts R2 operations per account, beside the server's count", async () => {
    const owner = await bootstrap("owner");
    await onPlan(owner, "free");
    await env.DB.prepare("UPDATE plans SET class_a = 2 WHERE name = 'free'").run();

    const res = await api("/api/blobs", { method: "POST", token: owner.token, body: { chunks: 3, bytes: 300 } });
    const { id } = (await res.json()) as { id: string };
    const put = (idx: number) => api(`/api/blobs/${id}/${idx}`, { method: "PUT", token: owner.token, raw: new Uint8Array(100) });
    expect((await put(0)).status).toBe(200);
    expect((await put(1)).status).toBe(200);
    const third = await put(2);
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({ error: "r2_budget" });

    expect(await accountUsage(owner)).toMatchObject({ classA: 2, classABudget: 2 });
    const server = await env.DB.prepare("SELECT class_a FROM r2_usage WHERE month = ?").bind(month).first<{ class_a: number }>();
    expect(server?.class_a).toBe(2);
  });

  it("moves neither count when the server's budget is spent", async () => {
    const owner = await bootstrap("owner");
    await env.DB.prepare("INSERT INTO r2_usage (month, class_a) VALUES (?, 40)").bind(month).run();

    const { id } = (await (await reserve(owner, 100)).json()) as { id: string };
    const put = await api(`/api/blobs/${id}/0`, { method: "PUT", token: owner.token, raw: new Uint8Array(100) });
    expect(put.status).toBe(429);
    expect((await accountUsage(owner)).classA).toBe(0);
  });
});

/** Decisions §63. */
describe("how much history a plan keeps", () => {
  async function onHistoryPlan(clips: number | null, bytes: number | null): Promise<Credentials> {
    const owner = await bootstrap("owner");
    await onPlan(owner, "free");
    await env.DB.prepare("UPDATE plans SET max_clips = ?, clip_bytes = ? WHERE name = 'free'").bind(clips, bytes).run();
    return owner;
  }
  /** `n` clips already in history, oldest first, their envelopes `size` long. */
  async function history(who: Credentials, n: number, size: number, pinned = 0): Promise<void> {
    await env.DB.batch(
      Array.from({ length: n }, (_, i) =>
        env.DB.prepare(
          `INSERT INTO clips (id, user_id, device_id, type, envelope, content_hash, size, pinned, created_at)
           VALUES (?1, ?2, ?3, 'text', ?4, ?1, 1, ?5, ?6)`,
        ).bind(`old-${pinned}-${i}`, who.userId, who.deviceId, "e".repeat(size), pinned, 1000 + i),
      ),
    );
  }
  const copy = (who: Credentials, contentHash: string) =>
    api("/api/clips", {
      method: "POST",
      token: who.token,
      body: { type: "text", envelope: v2Envelope(who.deviceId), contentHash, size: 1, keyEpoch: 0 },
    });
  /** The next copy is the one that has the account's history counted. */
  const countNext = (who: Credentials) =>
    env.DB.prepare("UPDATE users SET clips_since_trim = ? WHERE id = ?").bind(TRIM_EVERY - 1, who.userId).run();
  const kept = async (who: Credentials, pinned = 0) =>
    (await env.DB.prepare("SELECT id FROM clips WHERE user_id = ? AND pinned = ? ORDER BY created_at DESC").bind(who.userId, pinned).all<{ id: string }>())
      .results.map((row) => row.id);

  it("lets the oldest go past the plan's number of clips, and keeps the pinned", async () => {
    const owner = await onHistoryPlan(5, null);
    await history(owner, 8, 10);
    await history(owner, 3, 10, 1);
    await countNext(owner);
    const { id } = (await (await copy(owner, "newest")).json()) as { id: string };
    await vi.waitFor(async () => expect(await kept(owner)).toEqual([id, "old-0-7", "old-0-6", "old-0-5", "old-0-4"]));
    expect(await kept(owner, 1)).toHaveLength(3);
  });

  it("lets the oldest go past the plan's bytes", async () => {
    const owner = await onHistoryPlan(null, 1000);
    await history(owner, 5, 300);
    await countNext(owner);
    const { id } = (await (await copy(owner, "newest")).json()) as { id: string };
    await vi.waitFor(async () => expect(await kept(owner)).toEqual([id, "old-0-4", "old-0-3", "old-0-2"]));
  });

  it("counts only every so often, and never on a plan without a limit", async () => {
    const owner = await onHistoryPlan(2, null);
    await history(owner, 4, 10);
    expect((await copy(owner, "one")).status).toBe(200);
    expect(await kept(owner)).toHaveLength(5);

    await onPlan(owner, "unlimited");
    await countNext(owner);
    expect((await copy(owner, "two")).status).toBe(200);
    expect(await kept(owner)).toHaveLength(6);
  });

  it("takes a file with the clip that held it", async () => {
    const owner = await onHistoryPlan(1, null);
    expect((await fileClip(owner, "image", [100])).status).toBe(200);
    await countNext(owner);
    expect((await copy(owner, "newest")).status).toBe(200);
    await vi.waitFor(async () => expect((await env.DB.prepare("SELECT id FROM blobs").all()).results).toEqual([]));
    expect((await env.BLOBS.list()).objects).toEqual([]);
  });

  it("holds pins to the same limits, by refusing the next one", async () => {
    const owner = await onHistoryPlan(null, 1000);
    await history(owner, 5, 300);
    const pin = (n: number) => api(`/api/clips/old-0-${n}/pin`, { method: "POST", token: owner.token, body: { pinned: true } });
    for (const n of [0, 1, 2]) expect((await pin(n)).status).toBe(200);
    expect((await pin(2)).status).toBe(200); // already pinned
    const refused = await pin(3);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { message: string }).message).toMatch(/pinned clips/);

    await env.DB.prepare("UPDATE plans SET max_clips = 3, clip_bytes = NULL WHERE name = 'free'").run();
    expect((await pin(3)).status).toBe(403);
  });

  it("does not let a pinned clip grow when it is copied again", async () => {
    const owner = await onHistoryPlan(null, 100_000);
    const { id } = (await (await copy(owner, "pinned")).json()) as { id: string };
    await api(`/api/clips/${id}/pin`, { method: "POST", token: owner.token, body: { pinned: true } });
    await copy(owner, "on top");
    const again = (tag: string) =>
      api("/api/clips", {
        method: "POST",
        token: owner.token,
        body: { type: "text", envelope: v2Envelope(owner.deviceId, "text", tag), contentHash: "pinned", size: 1, keyEpoch: 0 },
      });
    expect((await again("x".repeat(5000))).status).toBe(413);
    expect((await again("y")).status).toBe(200);
  });
});

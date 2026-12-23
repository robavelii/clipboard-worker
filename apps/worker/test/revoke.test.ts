/** Signing another device out takes the passphrase, and the rest hear of it (decisions §65). */

import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { authHashOf, toBase64Url } from "@clipsync/crypto";
import type { Credentials, Device, PairCodeResponse, ServerMessage, TicketResponse } from "@clipsync/protocol";
import { api, bootstrap, freshAddress } from "./helpers";

const newProof = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

async function pair(token: string, deviceName: string): Promise<Credentials> {
  const { code } = (await (await api("/api/devices/pair-code", { method: "POST", token })).json()) as PairCodeResponse;
  return (await (await api("/api/devices/pair", { method: "POST", body: { code, deviceName, platform: "linux" } })).json()) as Credentials;
}

const revoke = (by: Credentials, id: string, body?: unknown) => api(`/api/devices/${id}`, { method: "DELETE", token: by.token, body });
const works = async (who: Credentials) => (await api("/api/auth/me", { token: who.token })).status === 200;

/** What a device's socket receives. */
async function listen(who: Credentials): Promise<ServerMessage[]> {
  const { ticket } = (await (await api("/api/sync/ticket", { method: "POST", token: who.token })).json()) as TicketResponse;
  const res = await SELF.fetch(`https://clip.test/api/sync/ws?ticket=${ticket}`, { headers: { upgrade: "websocket" } });
  const heard: ServerMessage[] = [];
  res.webSocket!.accept();
  res.webSocket!.addEventListener("message", (e) => heard.push(JSON.parse(e.data as string) as ServerMessage));
  return heard;
}

// One account for the file: bootstrap always enrols into the admin's.
describe("revoking another device", () => {
  it("needs no proof while the account has no passphrase to prove", async () => {
    const owner = await bootstrap("owner");
    const phone = await pair(owner.token, "phone");
    expect((await revoke(owner, phone.deviceId)).status).toBe(200);
    expect(await works(phone)).toBe(false);
  });

  it("is refused without the passphrase's proof once there is one", async () => {
    const owner = await bootstrap("owner");
    const proof = newProof();
    const set = await api("/api/vault/key", {
      method: "PUT",
      token: owner.token,
      body: { wrappedVaultKey: "k1.aXY.Y3Q", authHash: await authHashOf(proof) },
    });
    expect(set.status).toBe(200);
    const phone = await pair(owner.token, "phone");

    for (const body of [undefined, {}, { authProof: "" }, { authProof: 7 }, { authProof: newProof() }]) {
      expect((await revoke(owner, phone.deviceId, body)).status).toBe(403);
    }
    expect(await works(phone)).toBe(true);

    expect((await revoke(owner, phone.deviceId, { authProof: proof })).status).toBe(200);
    expect(await works(phone)).toBe(false);
    expect((await revoke(owner, phone.deviceId, { authProof: proof })).status).toBe(404);

    // A device can always sign itself out.
    const tablet = await pair(owner.token, "tablet");
    expect((await api("/api/devices/me", { method: "DELETE", token: tablet.token })).status).toBe(200);

    // The others are told which device went, and which one did it.
    const lost = await pair(owner.token, "lost laptop");
    const desk = await pair(owner.token, "desk");
    const [ownerHears, deskHears, lostHears] = [await listen(owner), await listen(desk), await listen(lost)];
    expect((await revoke(owner, lost.deviceId, { authProof: proof })).status).toBe(200);
    const told = expect.objectContaining({ type: "device.revoked", origin: owner.deviceId, deviceId: lost.deviceId, deviceName: "lost laptop", byName: "owner" });
    await expect.poll(() => deskHears).toContainEqual(told);
    expect(ownerHears.map((m) => m.type)).not.toContain("device.revoked");
    expect(lostHears.map((m) => m.type)).not.toContain("device.revoked");
    expect(lostHears.map((m) => m.type)).toContain("revoked");
    const { devices } = (await (await api("/api/devices", { token: owner.token })).json()) as { devices: Device[] };
    expect(devices.map((d) => d.id)).not.toContain(lost.deviceId);

    // Guessing the passphrase here is limited as it is at sign-in.
    const ip = freshAddress();
    const guesses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await api(`/api/devices/${desk.deviceId}`, { method: "DELETE", token: owner.token, body: { authProof: newProof() }, ip });
      guesses.push(res.status);
    }
    expect(guesses[0]).toBe(403);
    expect(guesses.at(-1)).toBe(429);
  });
});

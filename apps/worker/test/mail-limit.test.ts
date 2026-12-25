/** How many codes one address can be mailed in a day, whoever asks (decisions §63). */

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Credentials } from "@clipsync/protocol";
import { outbox } from "../src/mail";
import { purgeExpired } from "../src/purge";
import { api, bootstrap } from "./helpers";

const DAY = 86_400_000;
const address = () => `gus-${crypto.randomUUID()}@example.org`;
const mailsTo = (email: string) => outbox.filter((m) => m.to === email);

/** Ask a minute after the last time, so that only the daily limit is in the way. */
async function minuteLater() {
  await env.DB.batch([
    env.DB.prepare("UPDATE email_codes SET sent_at = sent_at - 61000"),
    env.DB.prepare("UPDATE email_changes SET sent_at = sent_at - 61000"),
  ]);
}
async function signupCode(email: string): Promise<number> {
  await minuteLater();
  return (await api("/api/signup/email", { method: "POST", body: { email } })).status;
}
async function changeCode({ token }: Credentials, email: string): Promise<number> {
  await minuteLater();
  return (await api("/api/account/email/code", { method: "POST", token, body: { email } })).status;
}

describe("codes mailed to one address", () => {
  it("stop at ten a day, and the last one still works", async () => {
    const email = address();
    for (let i = 0; i < 10; i++) expect(await signupCode(email)).toBe(202);
    expect(await signupCode(email)).toBe(429);
    expect(mailsTo(email)).toHaveLength(10);
    const refused = await api("/api/signup/email", { method: "POST", body: { email } });
    expect(await refused.json()).toMatchObject({ message: "no more codes for this address today -- try again tomorrow" });
    expect(await signupCode(address())).toBe(202);

    const code = /\b(\d{6})\b/.exec(mailsTo(email).at(-1)!.text)![1]!;
    const res = await api("/api/signup", { method: "POST", body: { email, code, deviceName: "phone", platform: "android" } });
    expect(res.status).toBe(200);
  });

  it("start over a day later, and not when the purge runs", async () => {
    const email = address();
    for (let i = 0; i < 10; i++) await signupCode(email);
    await env.DB.prepare("UPDATE email_codes SET expires_at = 1").run();
    await purgeExpired(env, Date.now());
    expect(await signupCode(email)).toBe(429);
    await env.DB.prepare("UPDATE mail_counts SET day_start = day_start - ?").bind(DAY).run();
    expect(await signupCode(email)).toBe(202);
  });

  it("are counted together, however they are asked for", async () => {
    const [one, two] = [await bootstrap("one"), await bootstrap("two")];
    const email = address();
    for (let i = 0; i < 4; i++) expect(await signupCode(email)).toBe(202);
    for (let i = 0; i < 6; i++) expect(await changeCode(one, email)).toBe(202);
    expect(await changeCode(two, email)).toBe(429);
    expect(await signupCode(email)).toBe(429);
    const [name, domain] = email.split("@");
    expect(await signupCode(`${name}+again@${domain}`)).toBe(429);
  });

  it("count only when one was sent", async () => {
    const email = address();
    for (let i = 0; i < 12; i++) expect((await api("/api/signup/email", { method: "POST", body: { email } })).status).toBe(202);
    expect(mailsTo(email)).toHaveLength(1);
    expect(await env.DB.prepare("SELECT sent FROM mail_counts").first("sent")).toBe(1);
  });
});

it("the count names no address, and goes after a day", async () => {
  const email = address();
  await signupCode(email);
  const { results } = await env.DB.prepare("SELECT * FROM mail_counts").all();
  expect(results).toHaveLength(1);
  expect(JSON.stringify(results)).not.toContain(email.split("@")[0]);
  await purgeExpired(env, Date.now() + DAY + 1);
  expect((await env.DB.prepare("SELECT * FROM mail_counts").all()).results).toEqual([]);
});

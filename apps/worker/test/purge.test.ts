/** The hourly purge leaves nothing that has expired (purge.ts). */

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { purgeExpired } from "../src/purge";
import { bootstrap } from "./helpers";

const TABLES = ["email_codes", "email_changes", "deletion_codes", "signup_invites", "pair_codes", "sync_tickets"] as const;

/** One row in each table of codes and tickets, all expiring at `expiresAt`. */
async function codesExpiring(expiresAt: number, userId: string, deviceId: string): Promise<void> {
  const row = (sql: string, ...values: unknown[]) => env.DB.prepare(sql).bind(...values, expiresAt);
  await env.DB.batch([
    row("INSERT INTO email_codes (email, code_hash, sent_at, expires_at) VALUES (?, 'h', 0, ?)", `kim-${crypto.randomUUID()}@example.org`),
    row("INSERT INTO email_changes (user_id, email, code_hash, sent_at, expires_at) VALUES (?, 'kim@example.org', 'h', 0, ?)", userId),
    row("INSERT INTO deletion_codes (user_id, code_hash, sent_at, expires_at) VALUES (?, 'h', 0, ?)", userId),
    row("INSERT INTO signup_invites (code_hash, created_at, expires_at) VALUES (?, 0, ?)", crypto.randomUUID()),
    row("INSERT INTO pair_codes (code_hash, user_id, created_at, expires_at) VALUES (?, ?, 0, ?)", crypto.randomUUID(), userId),
    row("INSERT INTO sync_tickets (ticket_hash, user_id, device_id, expires_at) VALUES (?, ?, ?, ?)", crypto.randomUUID(), userId, deviceId),
  ]);
}

const left = async () =>
  Object.fromEntries(
    await Promise.all(
      TABLES.map(async (table) => [table, (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n]),
    ),
  );
const each = (n: number) => Object.fromEntries(TABLES.map((table) => [table, n]));

describe("the hourly purge", () => {
  it("clears codes, tickets and invites that have expired", async () => {
    const { userId, deviceId } = await bootstrap();
    const now = Date.now();
    await codesExpiring(now - 1, userId, deviceId);
    await purgeExpired(env, now);
    expect(await left()).toEqual(each(0));
  });

  it("leaves the ones still good", async () => {
    const { userId, deviceId } = await bootstrap();
    const now = Date.now();
    await codesExpiring(now + 60_000, userId, deviceId);
    await purgeExpired(env, now);
    expect(await left()).toEqual(each(1));
  });
});

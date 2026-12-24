/** The daily limit on mailed codes, on this server's own SQLite (decisions §63). */

import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startServer } from "../src/server";

it("mails an address ten codes a day, and no more", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "clipsync-mail-"));
  const sent: string[] = [];
  const server = await startServer({
    dataDir,
    port: 0,
    adminSecret: "test-admin-secret",
    log: () => {},
    vars: { SIGNUP: "open" },
    mailer: { send: async (message) => void sent.push(message.to) },
  });
  const db = new DatabaseSync(join(dataDir, "clipsync.db"));
  const ask = async () => {
    // A minute later, so only the daily limit is in the way.
    db.exec("UPDATE email_codes SET sent_at = sent_at - 61000");
    const res = await fetch(`${server.url}/api/signup/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "gus@example.org" }),
    });
    return { status: res.status, body: await res.text() };
  };
  const count = () => db.prepare("SELECT sent FROM mail_counts").all().map((row) => row.sent);
  try {
    expect((await ask()).status).toBe(202);
    expect((await ask()).status).toBe(202);
    expect(count()).toEqual([2]);
    // Not eight more requests: this server's limit per minute would answer first.
    db.exec("UPDATE mail_counts SET sent = 9");
    expect((await ask()).status).toBe(202);
    expect(await ask()).toMatchObject({ status: 429, body: expect.stringContaining("no more codes for this address today") });
    expect(count()).toEqual([10]);
    expect(sent).toHaveLength(3);
  } finally {
    db.close();
    await server.close();
  }
});

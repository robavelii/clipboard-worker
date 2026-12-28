import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "@clipsync/client";
import { checkoutAddress, describePurchase } from "../src/billing";

/** What Settings says about a purchase, and where its button may lead (decisions §71). */

const at = Date.UTC(2027, 11, 26, 12);
const date = new Date(at).toLocaleDateString(undefined, { dateStyle: "long" });

describe("describePurchase", () => {
  it.each([
    [{ kind: "yearly", status: "active", endsAt: at, renews: true }, `Paid yearly. Renews on ${date}.`],
    [{ kind: "yearly", status: "active", endsAt: at, renews: false }, `Cancelled. Yours until ${date}.`],
    [{ kind: "yearly", status: "past_due", endsAt: at, renews: true }, "The last payment failed. Update your payment method to keep this plan."],
    [{ kind: "lifetime", status: "active", endsAt: null, renews: false }, "Paid once, for life."],
  ])("%j", (purchase, text) => {
    expect(describePurchase(purchase)).toBe(text);
  });
});

describe("checkoutAddress", () => {
  it("only ever leaves for a web page", () => {
    expect(checkoutAddress("https://pay.example/?_ptxn=1")).toBe("https://pay.example/?_ptxn=1");
    expect(() => checkoutAddress("javascript:alert(1)")).toThrow();
    expect(() => checkoutAddress("nonsense")).toThrow();
  });
});

describe("ApiClient.billing", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (status: number, body: unknown) => vi.stubGlobal("fetch", async () => Response.json(body, { status }));

  it("is null on a server without billing", async () => {
    answer(404, { error: "not_found", message: "no such endpoint" });
    expect(await new ApiClient("https://clip.test", "t").billing()).toBeNull();
  });

  it("still reports other failures", async () => {
    answer(500, { error: "internal", message: "internal error" });
    await expect(new ApiClient("https://clip.test", "t").billing()).rejects.toThrow("internal error");
  });
});

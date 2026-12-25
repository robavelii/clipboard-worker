/** What the server's billing says, in words (decisions §71). */

import type { AccountPurchase } from "@clipsync/protocol";

export function describePurchase({ kind, status, endsAt, renews }: AccountPurchase): string {
  if (kind === "lifetime") return "Paid once, for life.";
  if (status === "past_due") return "The last payment failed. Update your payment method to keep this plan.";
  if (endsAt === null) return "Paid yearly.";
  const date = new Date(endsAt).toLocaleDateString(undefined, { dateStyle: "long" });
  return renews ? `Paid yearly. Renews on ${date}.` : `Cancelled. Yours until ${date}.`;
}

/** The checkout's address, if it is a web page: the browser is about to be sent there. */
export function checkoutAddress(url: string): string {
  const { protocol } = new URL(url);
  if (protocol !== "https:" && protocol !== "http:") throw new Error("the server sent a checkout address that isn't a web page");
  return url;
}

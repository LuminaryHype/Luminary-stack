// Which HIP-4 outcome to list next (scripts/outcome-lister.ts, run once a day): one weekly "BTC above $X" question is kept
// open. Nothing is due while a listed one settles more than LEAD_S ahead; then the soonest weekly BTC question settling
// beyond that is picked, at the strike nearest BTC's price, so each week's market is listed about two days before the
// last one closes. Pure: the script reads HyperCore and the chain and does the listing (list-outcome.ts).
import { settleTimeOf } from "./outcomeKeeper";

export const LEAD_S = 2 * 86_400;

/** An open outcome as HyperCore's outcomeMeta gives it. */
export interface HlOutcome {
  outcome: number;
  name: string;
  description: string;
  quoteToken: string;
}

/** A weekly BTC binary-price question (USDC, one readable settle time), or null for anything else. */
export function weeklyBtc(o: HlOutcome): { outcome: number; threshold: number; settles: number } | null {
  if (o.name !== "template:binaryPrice" || o.quoteToken !== "USDC") return null;
  const f = Object.fromEntries(o.description.split("|").map((kv) => [kv.slice(0, kv.indexOf(":")), kv.slice(kv.indexOf(":") + 1)]));
  const threshold = Number(f["threshold"]);
  const settles = settleTimeOf(o.description);
  if (f["perp"] !== "BTC" || !f["priceDescription"]?.includes("(weekly)") || !(threshold > 0) || settles === null) return null;
  return { outcome: o.outcome, threshold, settles };
}

/**
 * The outcome to list now, or null. `listed`: the settle times of the desk's listed, unresolved outcomes (unix
 * seconds); `listedIds`: every outcome id the desk already has; `btc`: BTC's price.
 */
export function nextListing(open: HlOutcome[], listed: number[], listedIds: number[], btc: number, now: number) {
  if (listed.some((t) => t > now + LEAD_S)) return null;
  const weekly = open.map(weeklyBtc).filter((w) => w !== null && w.settles > now + LEAD_S && !listedIds.includes(w.outcome));
  if (!weekly.length) return null; // HyperCore has not opened next week's questions yet: the next run tries again
  const soonest = Math.min(...weekly.map((w) => w!.settles));
  return weekly
    .filter((w) => w!.settles === soonest)
    .sort((a, b) => Math.abs(a!.threshold - btc) - Math.abs(b!.threshold - btc) || a!.outcome - b!.outcome)[0]!;
}

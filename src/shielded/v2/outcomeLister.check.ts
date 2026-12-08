// bun src/shielded/v2/outcomeLister.check.ts: which weekly BTC question the daily lister lists, and when.
import assert from "node:assert/strict";
import { type HlOutcome, LEAD_S, nextListing, weeklyBtc } from "./outcomeLister";

const q = (outcome: number, threshold: number, time: string, perp = "BTC", weekly = true): HlOutcome => ({
  outcome,
  name: "template:binaryPrice",
  quoteToken: "USDC",
  venue: "skew",
  description: `perp:${perp}|priceDescription:the Hyperliquid ${perp} perp trade${weekly ? " (weekly)" : ""}|seconds:90|threshold:${threshold}|time:${time}`,
});
const t = (s: string) => Date.parse(s) / 1000;
const now = t("2026-12-12T09:00:00Z");
const open = [
  q(1, 47000, "20261214-0800"), // settles within two days
  q(2, 46000, "20261221-0800"),
  q(3, 48000, "20261221-0800"),
  q(4, 47000, "20261221-0800"),
  q(5, 47100, "20261228-0800"), // a later week
  q(6, 47050, "20261221-0800", "ETH"), // not BTC
  q(7, 47050, "20261221-0800", "BTC", false), // not weekly
  { ...q(8, 47050, "20261221-0800"), quoteToken: "USDH" }, // not USDC
  { ...q(9, 47050, "20261221-0800"), name: "template:priceTouch" },
];
assert.equal(weeklyBtc(open[5]!), null);
assert.equal(weeklyBtc({ ...open[1]!, venue: "out" }), null, "another venue's lookalike");
assert.equal(weeklyBtc({ ...open[1]!, venue: undefined }), null, "no venue");
assert.equal(weeklyBtc({ ...open[1]!, description: open[1]!.description + "|perp:BTC" }), null, "a key given twice");
assert.equal(weeklyBtc(open[6]!), null);
assert.deepEqual(weeklyBtc(open[1]!), { outcome: 2, threshold: 46000, settles: t("2026-12-21T08:00:00Z") });

assert.equal(nextListing(open, [now + LEAD_S + 60], [], 47_200, now), null, "a listed question settles beyond two days: nothing due");
assert.equal(nextListing(open, [t("2026-12-14T08:00:00Z")], [1], 47_200, now)?.outcome, 4, "due: the soonest week beyond two days, strike nearest the price");
assert.equal(nextListing(open, [], [], 47_800, now)?.outcome, 3, "nothing open: the same week, nearest strike");
assert.equal(nextListing(open, [], [4], 47_200, now)?.outcome, 3, "an outcome the desk already has is never listed again");
assert.equal(nextListing(open.slice(0, 1), [], [], 47_200, now), null, "next week's not open on HyperCore yet: nothing");
assert.equal(nextListing([q(10, 47000, "20261221-0800"), q(11, 47400, "20261221-0800")], [], [], 47_200, now)?.outcome, 10, "a tie: the lower outcome id");
assert.equal(nextListing([q(12, 30000, "20261221-0800")], [], [], 47_200, now), null, "a strike over 20% from the price");
assert.equal(nextListing([q(13, 47000, "20270104-0800")], [], [], 47_200, now), null, "settling over 10 days out");
console.log("outcome-lister.check: ok");

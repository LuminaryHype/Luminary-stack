// bun src/shielded/v2/risk.check.ts: the liquidation and funding view's rules. Tags decode back to the side and bucket
// the circuit's tag() made (and the ticket test call's 5x tickets sit at the 20% edges); the public book counts every
// ticket once, and flags exactly the buckets a price has reached, as TicketBook.liquidate would; funding follows
// TicketDesk.accrue: whole millionths, the paying side's index grows by |rate| · px / 1e6, and an hour over the 4% cap is
// refused; the 30 days of real HyperCore rates only ever add.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MAX_RATE_PPM, decodeTag, fundingIndexes, liquidationMap } from "./risk";
import { tag } from "./ticketClear";
import { liqBucket } from "./tickets";

// tags: both sides, small and large buckets
for (const [long, b] of [[true, 0n], [false, 0n], [true, 160n], [false, 240n], [true, (1n << 100n) + 7n]] as const) {
  assert.deepEqual(decodeTag(tag(long, b)), { long, bucket: b });
}
const STEP = 300_000_000n;
const REF = 60_000_000_000n;
// a 5x long at $60,000 is liquidated at $48,000 (bucket 160), a 5x short at $72,000 (bucket 240)
const long5 = liqBucket(true, 100_000n, REF, (100_000n * REF) / 1_000_000n / 5n, STEP);
const short5 = liqBucket(false, 100_000n, REF, (100_000n * REF) / 1_000_000n / 5n, STEP);
assert.deepEqual([long5, short5], [160n, 240n]);

const fx = JSON.parse(readFileSync("src/shielded/v2/risk-fixtures.json", "utf8"));
const tags: bigint[] = fx.tags.map(BigInt);
const map = liquidationMap(tags, BigInt(fx.step), BigInt(fx.refPx));
assert.equal(map.reduce((t, b) => t + b.tickets, 0), tags.length, "every ticket counted once");
assert.ok(map.every((b) => (b.long ? b.edge < fx.refPx : b.edge > fx.refPx) === !b.liquidated), "flagged exactly when the reference reached the edge");
assert.ok(map.some((b) => b.tickets > 1), "tickets share buckets: only counts are public");
// a 20% drop reaches every long bucket at or above $48,000·(drop): those and only those flag
const drop = (BigInt(fx.refPx) * 80n) / 100n;
const after = liquidationMap(tags, BigInt(fx.step), drop);
for (const b of after.filter((x) => x.long)) assert.equal(b.liquidated, drop <= BigInt(b.edge));
assert.ok(after.filter((b) => b.long && b.liquidated).length > map.filter((b) => b.long && b.liquidated).length, "a drop liquidates more long buckets");

// funding: one hour each way, rounding to whole millionths, and the cap
const f = fundingIndexes([
  { time: 0, rate: 0.0000125, px: 60_000_000_000 }, // 12.5 ppm → 13: longs pay 13 · 60,000 = $0.78 a BTC
  { time: 1, rate: -0.00001, px: 60_000_000_000 }, // shorts pay 10 ppm: $0.60
  { time: 2, rate: 0.05, px: 60_000_000_000 }, // 5% an hour: over the cap, refused
]);
assert.deepEqual(f.map((h) => [h.paidLong, h.paidShort, h.capped]), [[780_000, 0, false], [780_000, 600_000, false], [780_000, 600_000, true]]);
assert.equal(MAX_RATE_PPM, 40_000n);

// the real rates: indexes only grow, and they add up to the hours' own payments
const real = fundingIndexes(fx.funding);
assert.ok(real.every((h, i) => i === 0 || (h.paidLong >= real[i - 1]!.paidLong && h.paidShort >= real[i - 1]!.paidShort)));
const owed = fx.funding.reduce((t: bigint, h: { rate: number; px: number }) => {
  const ppm = BigInt(Math.round(h.rate * 1e6));
  const abs = ppm < 0n ? -ppm : ppm;
  return abs > MAX_RATE_PPM ? t : t + (abs * BigInt(h.px)) / 1_000_000n;
}, 0n);
assert.equal(BigInt(real.at(-1)!.paidLong + real.at(-1)!.paidShort), owed);
const last = real.at(-1)!;
console.log(
  `risk.check (v2): ok (${tags.length} tickets in ${map.length} public buckets, ${map.filter((b) => b.liquidated).length} at the edge now; ` +
    `${real.length} real funding hours: a BTC long paid $${(last.paidLong / 1e6).toFixed(2)}, a short $${(last.paidShort / 1e6).toFixed(2)})`,
);

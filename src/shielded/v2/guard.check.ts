// bun src/shielded/v2/guard.check.ts: the liquidation guard. A 5x BTC long opened at $60,000 sits at the $48,000 edge
// (the circuit's own bucket rule): safe at $60,000 (20% of room), "watch" at $52,000, "danger" at $49,000, liquidated at
// $48,000 and below; a 3x short mirrors it. Value and P&L follow the circuit's ticketValue, funding paid since opening
// lowers them, and a bucket liquidated since opening is final whatever the price does after.
import assert from "node:assert/strict";
import { guard, type Position } from "./guard";
import { liqBucket } from "./tickets";

const STEP = 300_000_000n;
const E = 60_000_000_000n;
const Q = 100_000n; // 0.1 BTC
const open = (long: boolean, lev: bigint, name: string): Position => {
  const margin = (Q * E) / 1_000_000n / lev;
  return { name, long, qty: Q, entryPx: E, margin, paid0: [0n, 0n], bucket: liqBucket(long, Q, E, margin, STEP), step: STEP };
};
const long5 = open(true, 5n, "BTC long 5x");
const short3 = open(false, 3n, "BTC short 3x");
const at = (p: Position, usd: number, paid: [bigint, bigint] = [0n, 0n], deadGen = false) => guard(p, { px: BigInt(usd) * 1_000_000n, paid, deadGen });

assert.equal(at(long5, 60_000).edge, 48_000_000_000n, "5x long: liquidated at $48,000");
assert.deepEqual([60_000, 52_000, 49_000, 48_000, 47_000].map((u) => at(long5, u).status), ["safe", "watch", "danger", "liquidated", "liquidated"]);
assert.ok(Math.abs(at(long5, 60_000).room! - 0.2) < 1e-9, "20% of room at entry");
assert.equal(at(short3, 60_000).edge, 79_800_000_000n, "3x short: $80,000 rounded one step early, to $79,800 (bucket rule)");
assert.deepEqual([60_000, 75_000, 79_000, 79_800].map((u) => at(short3, u).status), ["safe", "watch", "danger", "liquidated"]);

// value and P&L: +$1,000 on 0.1 BTC is +$100; funding paid since opening comes off; liquidated is worth nothing
assert.equal(at(long5, 61_000).pnl, 100_000_000n);
assert.equal(at(long5, 61_000, [5_000_000n, 0n]).pnl, 99_500_000n, "longs paid $5 a BTC of funding: $0.50 on 0.1 BTC");
assert.equal(at(long5, 47_000).value, 0n);
assert.equal(at(long5, 60_000, [0n, 0n], true).status, "liquidated", "a dead generation is final, even back at entry");
assert.equal(Math.round(at(long5, 60_000).leverage), 5);
console.log("guard.check (v2): ok (edges from the circuit's bucket rule, safe / watch / danger / liquidated thresholds, value and funding by ticketValue)");

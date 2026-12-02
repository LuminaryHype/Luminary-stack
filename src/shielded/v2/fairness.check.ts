// bun src/shielded/v2/fairness.check.ts: V2 Fairness watch on real V2 call data. A real outcome call (the engine's own
// fills) gives every order its verdict and the counts match the call's totals; a real 256-order spot call reports its
// left-out slots from the settle mask, an empty slot is never counted, and a desk that cannot leave orders out refuses a
// mask.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ready } from "../protocol";
import { CAN_LEAVE_OUT, fairnessOf, verdictOf } from "./fairness";
import { type OutcomeOrder, clearOutcomeCall } from "./outcomeClear";

await ready();

// verdicts on a real outcome call (circuits_v2/outcome_cross's case, through the engine)
const o = (side: 0 | 1, buy: boolean, qty: bigint, limitUsd: bigint, lock: bigint, i: number): OutcomeOrder => ({ owner: BigInt(11 + i), salt: BigInt(1 + i), label: BigInt(101 + i), side, buy, qty, hasLimit: true, limitUsd, lock });
const orders = [o(0, true, 10n, 620_000n, 6_300_000n, 0), o(1, true, 6n, 400_000n, 2_500_000n, 1), o(0, false, 3n, 550_000n, 3n, 2), o(0, true, 5n, 100_000n, 600_000n, 3)];
const r = clearOutcomeCall(orders, { market: 6n, quoteToken: 0x7e8n, quoteUnit: 1n, feeBps: 10n, feeOwner: 1n, feeBlinding: 2n });
const verdicts = orders.map((x, i) => verdictOf({ qty: x.qty, filled: r.filled[i]!, settled: true }));
assert.deepEqual(verdicts, ["partly filled", "filled", "filled", "not crossed"], "9 of 10, all 6, all 3, and a YES bid under p* not crossed");
assert.equal(verdictOf({ qty: 5n, filled: 0n, settled: false }), null, "no verdict before the call");
assert.equal(verdictOf({ qty: 5n, filled: 0n, settled: true, leftOut: true }), "left out by the settlement");
assert.equal(verdictOf({ qty: 5n, filled: 2n, settled: true, rolled: true }), "partly filled, rest rolled");

// left-out slots on a real 256-order spot call's order list
const list: string[] = JSON.parse(readFileSync("contracts/test/v2/fixtures/call256.json", "utf8")).commitments;
assert.equal(fairnessOf("auction_clear_v2", list).summary, "None: all 256 orders went through the proof.");
const f = fairnessOf("auction_clear_v2", list, (1n << 3n) | (1n << 200n));
assert.deepEqual(f.leftOut, [3, 200]);
assert.match(f.summary, /^2 of 256 orders left out \(slots 3, 200\)/);
assert.deepEqual(fairnessOf("auction_clear_v2", [...list.slice(0, 4), "0x00"], 1n << 4n).leftOut, [], "an empty slot is not an order");

// the other desks prove every slot
for (const c of ["spot_clear_h", "ticket_clear_v2", "square_clear", "outcome_cross"] as const) {
  assert.equal(CAN_LEAVE_OUT[c], false);
  assert.match(fairnessOf(c, list.slice(0, 70)).summary, /cannot leave an order out/);
  assert.throws(() => fairnessOf(c, list.slice(0, 70), 1n));
}
console.log("fairness.check (v2): ok (verdicts from a real outcome call; left-out slots on a 256-order call; four desks cannot leave orders out)");

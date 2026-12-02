// bun src/shielded/v2/outcomeClear.check.ts: the outcome call engine. The circuit's own test case gives the same price,
// fills and totals; and on random calls the complete sets always add up (YES demand filled = YES supply filled = the
// volume, paid − received = sets · 1 USDC, sets = yes bought − yes sold = no bought − no sold), no order pays more than
// its lock or its limit, and no seller gets less than its limit.
import assert from "node:assert/strict";
import { ready } from "../protocol";
import { type OutcomeCall, type OutcomeOrder, clearOutcomeCall } from "./outcomeClear";

await ready();
const ONE = 1_000_000n;
const CALL: OutcomeCall = { market: 6n, quoteToken: 0x7e8n, quoteUnit: 1n, feeBps: 10n, feeOwner: 424242n, feeBlinding: 777n };
const o = (x: Partial<OutcomeOrder> & Pick<OutcomeOrder, "side" | "buy" | "qty" | "limitUsd" | "lock">, i: number): OutcomeOrder => ({
  owner: BigInt(11 + i),
  salt: BigInt(1 + i),
  label: BigInt(101 + i),
  hasLimit: x.limitUsd !== 0n,
  ...x,
});

// circuits_v2/outcome_cross's test case
const r = clearOutcomeCall(
  [
    o({ side: 0, buy: true, qty: 10n, limitUsd: 620_000n, lock: 6_300_000n }, 0),
    o({ side: 1, buy: true, qty: 6n, limitUsd: 400_000n, lock: 2_500_000n }, 1),
    o({ side: 0, buy: false, qty: 3n, limitUsd: 550_000n, lock: 3n }, 2),
  ],
  CALL,
);
assert.equal(r.pStar, 600_000n);
assert.equal(r.volume, 9n);
assert.deepEqual(r.totals, [9n, 3n, 6n, 0n, 7_800_000n, 1_800_000n]);
assert.equal(r.sets, 6n);

// random calls
let seed = 7n;
const rnd = (n: bigint) => ((seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 63n)), seed % n);
for (let t = 0; t < 40; t++) {
  const n = 1 + Number(rnd(150n));
  const orders = Array.from({ length: n }, (_, i): OutcomeOrder => {
    const side = Number(rnd(2n)) as 0 | 1;
    const buy = rnd(2n) === 0n;
    const qty = 1n + rnd(500n);
    const limitUsd = rnd(5n) === 0n ? 0n : 1n + rnd(ONE - 1n);
    const lock = buy ? (qty * (limitUsd || ONE) * 10_010n) / 10_000n + rnd(1000n) : qty;
    return o({ side, buy, qty, limitUsd, lock }, i);
  });
  const c = clearOutcomeCall(orders, CALL);
  const [yb, ys, nb, ns, paid, received] = c.totals as [bigint, bigint, bigint, bigint, bigint, bigint];
  assert.equal(yb + ns, c.volume);
  assert.equal(ys + nb, c.volume);
  assert.equal(yb - ys, nb - ns);
  assert.equal(paid - received, (yb - ys) * ONE);
  orders.forEach((x, i) => {
    const q = c.filled[i]!;
    assert.ok(q <= x.qty);
    if (q === 0n) return;
    const price = x.side === 0 ? c.pStar : ONE - c.pStar;
    if (x.hasLimit) assert.ok(x.buy ? price <= x.limitUsd : price >= x.limitUsd, "a fill respects its limit");
    if (x.buy) assert.ok(q * price + (q * price * 10n + 9_999n) / 10_000n <= x.lock, "a buy never pays more than its lock");
  });
}
console.log("outcomeClear.check: ok (circuit case p* $0.60, 6 sets; 40 random calls add up)");

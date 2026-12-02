// Call replay (V2): a settled spot call replayed step by step from the operator's view (the opened orders), with each step
// as data the /v2 preview animates: the sealed slots the chain saw, the pinned price and band, the book's demand and
// supply at every candidate price, the clearing price and why, each order's fill, and the shard outputs. Built with the
// reference engine (server-side code, so the preview bundles it: circuits_v2/preview.fixture.ts); the preview then checks
// that the replayed fills are the real proofs' public fills, word for word. On a real call only the commitments, p*, the
// volume and the output notes are public: the replay needs the opened orders, which only the sealing key holds.
import { hex } from "../protocol";
import { type CallV2, type OrderV2, shardCall } from "./clearing";

/** The test calls' parameters and orders (contracts/test/v2/fixtures/call*.json come from these: circuits_v2/call.fixture.ts). */
export const FIXTURE_CALL: CallV2 = {
  asset: 0xc9f9n,
  unit: 10n ** 12n,
  quoteToken: 0x7e8n,
  quoteUnit: 1n,
  refUsd: 250_000_000n,
  capBps: 500n,
  quoteUsd: 1_000_000n,
  feeBps: 5n,
  feeOwner: 424242n,
  feeBlinding: 777n,
  rollAllowed: false,
};

/** Alternating buys and sells across the band: they cross, and pro rata leaves rounding units. */
export const fixtureOrders = (count: number): OrderV2[] =>
  Array.from({ length: count }, (_, i) => {
    const buy = i % 2 === 0;
    const qty = 1_000_000n + BigInt(i) * 7_919n;
    const limitUsd = (buy ? 246_000_000n : 244_000_000n) + BigInt(i % 9) * 1_000_000n;
    const lock = buy ? (qty * limitUsd * 101n) / 100n / 1_000_000n + 1n : qty;
    return { owner: BigInt(1000 + i), salt: BigInt(50_000 + i), buy, qty, hasLimit: true, limitUsd, roll: false, rollsLeft: 0n, lock, label: BigInt(900_000 + i) };
  });

export interface Replay {
  count: number;
  refUsd: number;
  lo: number;
  hi: number;
  feeBps: number;
  commitments: string[]; // step 1: what the chain saw, one sealed commitment a slot
  orders: { buy: boolean; qty: number; limitUsd: number; eff: number; filled: number; tier: "better" | "at" | "out" }[];
  levels: { price: number; demand: number; supply: number }[]; // step 3: every candidate price, low to high
  pStar: number;
  volume: number;
  reason: string; // step 4: why this price
  fills: string[][]; // step 6: each shard's fill notes, as the proof states them
  residuals: string[][];
}

const num = (x: bigint) => Number(x);

export function replayOf(orders: OrderV2[], call: CallV2 = FIXTURE_CALL): Replay {
  const c = shardCall(orders, call);
  const r = c.reference;
  const n = orders.length;
  const prices = [...new Set([r.lo, r.hi, ...r.eff.slice(0, n).filter((e, i) => r.size[i]! > 0n && e >= r.lo && e <= r.hi)])].sort((a, b) => (a < b ? -1 : 1));
  const depth = (p: bigint) => {
    let d = 0n;
    let s = 0n;
    orders.forEach((o, i) => (o.buy ? r.eff[i]! >= p && (d += r.size[i]!) : r.eff[i]! <= p && (s += r.size[i]!)));
    return { d, s };
  };
  const levels = prices.map((p) => {
    const { d, s } = depth(p);
    return { price: num(p), demand: num(d), supply: num(s) };
  });
  const most = levels.reduce((m, l) => Math.max(m, Math.min(l.demand, l.supply)), 0);
  const ties = levels.filter((l) => Math.min(l.demand, l.supply) === most).length;
  const reason =
    ties > 1
      ? `${ties} prices cross the most (${most / 1e6} UETH): the smallest imbalance between demand and supply wins, then the closest to the reference, then the lower price.`
      : `The most volume crosses here: ${most / 1e6} UETH.`;
  return {
    count: n,
    refUsd: num(call.refUsd),
    lo: num(r.lo),
    hi: num(r.hi),
    feeBps: num(call.feeBps),
    commitments: c.shards.flatMap((s) => s.commitments).slice(0, n).map(hex),
    orders: orders.map((o, i) => ({
      buy: o.buy,
      qty: num(o.qty),
      limitUsd: num(o.limitUsd),
      eff: num(r.eff[i]!),
      filled: num(c.filled[i]!),
      tier: r.better.filled[i]! > 0n || (o.buy ? r.eff[i]! > c.pStar : r.eff[i]! < c.pStar) ? "better" : r.eff[i] === c.pStar ? "at" : "out",
    })),
    levels,
    pStar: num(c.pStar),
    volume: num(c.volume),
    reason,
    fills: c.shards.map((s) => s.fills.map(hex)),
    residuals: c.shards.map((s) => s.residuals.map(hex)),
  };
}

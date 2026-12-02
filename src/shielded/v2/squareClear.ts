// Square calls: the reference settlement (the rules of circuits_v2/square_clear) and its shard witnesses.
import { H, blind } from "../protocol";
import { NOTE_KIND, noteV2, squareNote, squareOrderHash } from "./notes";

export { squareNote };

export const SHARD = 64;
export const SHARDS = 4;
const TAG_STATE = 17n;
const BPS = 10_000n;
const MICRO = 1_000_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export interface SquareOrder {
  owner: bigint;
  salt: bigint;
  label: bigint;
  mint: boolean;
  amount: bigint; // quote micro-units (mint) or note micro-units (redemption)
  limit: bigint; // micro-USD per note: the most a mint pays, the least a redemption takes
}

export interface SquareCall {
  market: bigint;
  quoteToken: bigint;
  quoteUnit: bigint;
  value: bigint; // pinned, micro-USD per note
  feeBps: bigint;
}

export const squareOrder = (o: SquareOrder, market: bigint) => squareOrderHash(o.owner, market, o.mint, o.amount, o.limit, o.salt, o.label);
const lockedNote = (o: SquareOrder, c: SquareCall, blinding: bigint) =>
  o.mint ? noteV2(NOTE_KIND.Margin, c.quoteToken, o.amount * c.quoteUnit, 0n, o.owner, blinding, o.label) : squareNote(c.market, o.amount, o.owner, blinding, o.label);

export function clearSquareCall(slots: (SquareOrder | null)[], c: SquareCall) {
  const count = Math.max(1, Math.ceil(slots.length / SHARD));
  if (count > SHARDS) throw new Error(`clearSquareCall: at most ${SHARDS * SHARD} orders in a call`);
  const orders = [...slots, ...Array<null>(count * SHARD - slots.length).fill(null)];
  const out = orders.map((o) => {
    if (!o) return { commitment: 0n, fill: 0n, refund: 0n, sums: [0n, 0n, 0n, 0n] };
    const commitment = squareOrder(o, c.market);
    const ok = o.mint ? c.value <= o.limit : c.value >= o.limit;
    if (!ok) return { commitment, fill: 0n, refund: lockedNote(o, c, blind(o.salt, 1n)), sums: [0n, 0n, 0n, 0n] };
    if (o.mint) {
      const units = ((o.amount - ceilDiv(o.amount * c.feeBps, BPS)) * MICRO) / c.value;
      return { commitment, fill: squareNote(c.market, units, o.owner, blind(o.salt, 0n), o.label), refund: 0n, sums: [units, 0n, o.amount, 0n] };
    }
    const gross = (o.amount * c.value) / MICRO;
    const payout = gross - ceilDiv(gross * c.feeBps, BPS);
    return { commitment, fill: noteV2(NOTE_KIND.Margin, c.quoteToken, payout * c.quoteUnit, 0n, o.owner, blind(o.salt, 0n), o.label), refund: 0n, sums: [0n, o.amount, 0n, payout] };
  });
  const hashState = (shard: bigint, sums: bigint[]) => H(TAG_STATE, shard, ...sums);
  const empty = { owner: 0n, salt: 0n, label: 0n, mint: false, amount: 0n, limit: 0n };
  let sums = [0n, 0n, 0n, 0n];
  const shards = [];
  for (let k = 0; k < count; k++) {
    const idx = [...Array(SHARD).keys()].map((j) => k * SHARD + j);
    const prev = { shard: BigInt(k), sums };
    const next = idx.reduce((acc, i) => acc.map((x, j) => x + out[i]!.sums[j]!), [...sums]);
    const last = k === count - 1;
    shards.push({
      orders: idx.map((i) => orders[i] ?? empty),
      prev,
      market: c.market,
      quote_token: c.quoteToken,
      quote_unit: c.quoteUnit,
      value: c.value,
      fee_bps: c.feeBps,
      commitments: idx.map((i) => out[i]!.commitment),
      fills: idx.map((i) => out[i]!.fill),
      refunds: idx.map((i) => out[i]!.refund),
      state_in: k === 0 ? 0n : hashState(prev.shard, prev.sums),
      state_out: hashState(BigInt(k + 1), next),
      last,
      totals: last ? next : [0n, 0n, 0n, 0n],
    });
    sums = next;
  }
  return { totals: sums, out, shards };
}

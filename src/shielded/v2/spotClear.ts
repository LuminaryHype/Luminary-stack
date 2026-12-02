// Spot calls on the HyperEVM pool with the remainder sent to HyperCore: the reference settlement (the rules of
// circuits_v2/spot_clear_h) and its shard witnesses.
import { allocate } from "../../server/luminary/engine/clearing";
import { H, blind } from "../protocol";
import { NOTE_KIND, noteV2, orderV2 } from "./notes";

export const SHARD = 64;
const TAG_STATE = 19n;
const BPS = 10_000n;
const MICRO = 1_000_000n;
const A = NOTE_KIND.Asset;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export interface SpotOrder {
  owner: bigint;
  salt: bigint;
  label: bigint;
  buy: boolean;
  qty: bigint; // asset micro-units
  limit: bigint; // micro-USD
  lock: bigint; // quote micro-units (buy) or asset micro-units (sell, = qty)
}

export interface SpotCallH {
  asset: bigint;
  unit: bigint;
  quoteToken: bigint;
  quoteUnit: bigint;
  refPx: bigint;
  slipBps: bigint;
}

export const commitSpot = (o: SpotOrder, asset: bigint) => orderV2(A, o.owner, asset, o.buy, o.qty, true, o.limit, false, 0n, o.lock, o.salt, o.label);

export function clearSpotCallH(slots: (SpotOrder | null)[], c: SpotCallH, fill: (netBuy: boolean, netAbs: bigint) => { filledAbs: bigint; avgPx: bigint }) {
  const count = Math.max(1, Math.ceil(slots.length / SHARD));
  const orders = [...slots, ...Array<null>(count * SHARD - slots.length).fill(null)];
  const buy = orders.map((o) => o?.buy ?? false);
  const size = orders.map((o) => {
    if (!o) return 0n;
    const ok = o.buy ? o.limit * BPS >= c.refPx * (BPS + c.slipBps) && o.lock >= ceilDiv(o.qty * o.limit, MICRO) : o.limit * BPS <= c.refPx * (BPS - c.slipBps) && o.lock === o.qty;
    return ok ? o.qty : 0n;
  });
  const total = (side: boolean) => size.reduce((a, s, i) => (buy[i] === side ? a + s : a), 0n);
  const [b, s] = [total(true), total(false)];
  const netBuy = b > s;
  const netAbs = netBuy ? b - s : s - b;
  const { filledAbs, avgPx } = netAbs === 0n ? { filledAbs: 0n, avgPx: 0n } : fill(netBuy, netAbs);
  const crossed = b < s ? b : s;
  const denom = crossed + filledAbs;
  const blend = crossed * c.refPx + filledAbs * avgPx;
  const buyPx = b > s && denom > 0n ? ceilDiv(blend, denom) : c.refPx;
  const sellPx = s > b && denom > 0n ? blend / denom : c.refPx;
  const targets: [bigint, bigint] = b > s ? [crossed + filledAbs, s] : s > b ? [b, crossed + filledAbs] : [b, s];
  const split = allocate(size, buy, targets);

  const out = orders.map((o, i) => {
    if (!o) return { commitment: 0n, fill: 0n, residual: 0n, paid: 0n, received: 0n };
    const q = split.filled[i]!;
    const commitment = commitSpot(o, c.asset);
    if (o.buy) {
      const cost = ceilDiv(q * buyPx, MICRO);
      return {
        commitment,
        fill: noteV2(A, c.asset, q * c.unit, 0n, o.owner, blind(o.salt, 0n), o.label),
        residual: noteV2(A, c.quoteToken, (o.lock - cost) * c.quoteUnit, 0n, o.owner, blind(o.salt, 1n), o.label),
        paid: cost,
        received: 0n,
      };
    }
    const proceeds = (q * sellPx) / MICRO;
    return {
      commitment,
      fill: noteV2(A, c.quoteToken, proceeds * c.quoteUnit, 0n, o.owner, blind(o.salt, 0n), o.label),
      residual: noteV2(A, c.asset, (o.lock - q) * c.unit, 0n, o.owner, blind(o.salt, 1n), o.label),
      paid: 0n,
      received: proceeds,
    };
  });

  let state = { shard: 0n, claims: [b, s], cutRem: [split.cutRem[0], split.cutRem[1]], cutIdx: [BigInt(split.cutIdx[0]), BigInt(split.cutIdx[1])], sums: [0n, 0n, 0n, 0n, 0n, 0n] };
  const hashState = (st: typeof state) => H(TAG_STATE, st.shard, ...st.claims, ...st.cutRem, ...st.cutIdx, ...st.sums);
  const empty = { owner: 0n, salt: 0n, label: 0n, buy: false, qty: 0n, limit: 0n, lock: 0n };
  const shards = [];
  for (let k = 0; k < count; k++) {
    const prev = state;
    const next = { ...prev, sums: [...prev.sums], shard: prev.shard + 1n };
    const idx = [...Array(SHARD).keys()].map((j) => k * SHARD + j);
    for (const i of idx) {
      next.sums[buy[i] ? 0 : 1]! += size[i]!;
      next.sums[buy[i] ? 2 : 3]! += split.filled[i]!;
      next.sums[4]! += out[i]!.paid;
      next.sums[5]! += out[i]!.received;
    }
    const last = k === count - 1;
    shards.push({
      orders: idx.map((i) => orders[i] ?? empty),
      bonus: idx.map((i) => split.bonus[i]!),
      prev: { shard: prev.shard, claims: prev.claims, cut_rem: prev.cutRem, cut_idx: prev.cutIdx, sums: prev.sums },
      asset: c.asset,
      unit: c.unit,
      quote_token: c.quoteToken,
      quote_unit: c.quoteUnit,
      ref_px: c.refPx,
      slip_bps: c.slipBps,
      net_buy: netBuy,
      net_abs: netAbs,
      filled_abs: filledAbs,
      avg_px: avgPx,
      commitments: idx.map((i) => out[i]!.commitment),
      fills: idx.map((i) => out[i]!.fill),
      residuals: idx.map((i) => out[i]!.residual),
      state_in: k === 0 ? 0n : hashState(prev),
      state_out: hashState(next),
      last,
      paid: last ? next.sums[4]! : 0n,
      received: last ? next.sums[5]! : 0n,
    });
    state = next;
  }
  const paid = out.reduce((a, x) => a + x.paid, 0n);
  const received = out.reduce((a, x) => a + x.received, 0n);
  return { b, s, netBuy, netAbs, filledAbs, avgPx, buyPx, sellPx, filled: split.filled, out, shards, paid, received };
}

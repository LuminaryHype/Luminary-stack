// Outcome calls: the reference settlement (the rules of circuits_v2/outcome_cross) and its shard witnesses. Every order
// is mapped to one order on YES and cleared by V1's engine (src/server/luminary/engine/clearing.ts) with the quote at 1
// (whole shares, micro-USD prices) over the band 0.00005–0.99995 around 0.50; each order then settles on its own side at
// that side's price (p* for YES, 1 − p* for NO).
import { allocate, clearAuction, type ClearOrder } from "../../server/luminary/engine/clearing";
import { FEE_LABEL, H, blind } from "../protocol";
import { NOTE_KIND, noteV2, orderV2, outcomeAsset, outcomeNote } from "./notes";

export { outcomeAsset, outcomeNote };

export const SHARD = 64;
export const SHARDS = 4;
export const GRID = SHARDS * SHARD + 2;
const TAG_STATE = 21n;
const BPS = 10_000n;
const ONE = 1_000_000n;
const REF = 500_000n;
const CAP = 9_999n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const min = (a: bigint, b: bigint) => (a < b ? a : b);

export interface OutcomeOrder {
  owner: bigint;
  salt: bigint;
  side: 0 | 1; // YES, NO
  buy: boolean;
  qty: bigint; // shares
  hasLimit: boolean;
  limitUsd: bigint; // micro-USD per share of its side
  lock: bigint; // quote micro-units (buy) or shares = qty (sell)
  label: bigint;
}

export interface OutcomeCall {
  market: bigint;
  quoteToken: bigint;
  quoteUnit: bigint;
  feeBps: bigint;
  feeOwner: bigint;
  feeBlinding: bigint;
}

export const outcomeOrder = (o: OutcomeOrder, market: bigint) =>
  orderV2(NOTE_KIND.Outcome, o.owner, outcomeAsset(market, o.side), o.buy, o.qty, o.hasLimit, o.limitUsd, false, 0n, o.lock, o.salt, o.label);
const margin = (c: OutcomeCall, amount: bigint, owner: bigint, blinding: bigint, label: bigint) =>
  noteV2(NOTE_KIND.Margin, c.quoteToken, amount * c.quoteUnit, 0n, owner, blinding, label);

/** The order as a YES order for the engine: its YES direction and an order whose effective limit is the circuit's. */
export function onYes(o: OutcomeOrder, feeBps: bigint): ClearOrder & { yesBuy: boolean; eff: bigint; size: bigint } {
  const limit = min(o.limitUsd, ONE);
  const afford = (o.lock * BPS) / (BPS + feeBps) / (o.qty === 0n ? 1n : o.qty);
  const sideLimit = o.buy ? (o.hasLimit ? min(limit, afford) : afford) : o.hasLimit ? limit : 0n;
  const size = o.buy ? o.qty : min(o.qty, o.lock);
  const [yesBuy, eff] = o.side === 0 ? [o.buy, sideLimit] : o.buy ? [false, ONE - min(sideLimit, ONE)] : [true, o.hasLimit ? ONE - limit : ONE];
  // the engine recomputes a buy's effective limit from its lock: give YES buys a lock that affords exactly `eff`
  const engineLock = yesBuy ? ceilDiv(eff * size * (BPS + feeBps), BPS) + size : size;
  return { buy: yesBuy, qty: size, hasLimit: true, limitUsd: eff, lock: engineLock, plain: true, yesBuy, eff, size };
}

interface State {
  shard: bigint;
  pStar: bigint;
  volume: bigint;
  gridLen: bigint;
  grid: bigint[];
  claims: bigint[];
  cutRem: bigint[];
  cutIdx: bigint[];
  buyMass: bigint[];
  sellMass: bigint[];
  buyAbove: bigint;
  sellBelow: bigint;
  sums: bigint[];
  feeSum: bigint;
  paid: bigint;
  received: bigint;
  out: bigint[];
}

const stateHash = (s: State) =>
  H(TAG_STATE, s.shard, s.pStar, s.volume, s.gridLen, ...s.claims, ...s.cutRem, ...s.cutIdx, ...s.sums, s.buyAbove, s.sellBelow, s.feeSum, s.paid, s.received, ...s.out, ...s.grid, ...s.buyMass, ...s.sellMass);

const stateInputs = (s: State) => ({
  shard: s.shard,
  p_star: s.pStar,
  volume: s.volume,
  grid_len: s.gridLen,
  grid: s.grid,
  claims: s.claims,
  cut_rem: s.cutRem,
  cut_idx: s.cutIdx,
  buy_mass: s.buyMass,
  sell_mass: s.sellMass,
  buy_above: s.buyAbove,
  sell_below: s.sellBelow,
  sums: s.sums,
  fee_sum: s.feeSum,
  paid: s.paid,
  received: s.received,
  out: s.out,
});

/**
 * What an order that filled `q` shares in a call cleared at YES price `pStar` gets: a buy its shares (fill) and the quote
 * left (residual), a sell its quote less the fee (fill) and the shares left (residual). Owners rebuild their notes with it.
 */
export function outcomeOutputs(o: OutcomeOrder, c: Pick<OutcomeCall, "market" | "quoteToken" | "quoteUnit" | "feeBps">, q: bigint, pStar: bigint) {
  const value = q * (o.side === 0 ? pStar : ONE - pStar);
  const fee = ceilDiv(value * c.feeBps, BPS);
  const m = (amount: bigint, b: bigint) => noteV2(NOTE_KIND.Margin, c.quoteToken, amount * c.quoteUnit, 0n, o.owner, b, o.label);
  return o.buy
    ? { value, fee, fill: outcomeNote(c.market, o.side, q, o.owner, blind(o.salt, 0n), o.label), residual: m(o.lock - value - fee, blind(o.salt, 1n)) }
    : { value, fee, fill: m(value - fee, blind(o.salt, 0n)), residual: outcomeNote(c.market, o.side, o.lock - q, o.owner, blind(o.salt, 1n), o.label) };
}

/** Clears `slots` as one outcome call: p*, every order's fill, and each shard's circuit inputs. */
export function clearOutcomeCall(slots: (OutcomeOrder | null)[], c: OutcomeCall) {
  const count = Math.max(1, Math.ceil(slots.length / SHARD));
  if (count > SHARDS) throw new Error(`clearOutcomeCall: at most ${SHARDS * SHARD} orders in a call`);
  const orders = [...slots, ...Array<null>(count * SHARD - slots.length).fill(null)];
  const yes = orders.map((o) => (o ? onYes(o, c.feeBps) : null));
  const ref = clearAuction(yes, { refUsd: REF, capBps: CAP, quoteUsd: 1n, feeBps: c.feeBps });
  const { lo, hi } = ref;
  const eff = yes.map((y) => y?.eff ?? 0n);
  const size = yes.map((y) => y?.size ?? 0n);
  if (ref.eff.some((e, i) => yes[i] && size[i]! > 0n && e !== eff[i])) throw new Error("clearOutcomeCall: engine limits differ");
  const buy = yes.map((y) => y?.yesBuy ?? false);
  const price = ref.pStar;
  const volume = ref.volume;

  const prices = new Set<bigint>([lo, hi]);
  yes.forEach((y, i) => y && size[i]! > 0n && eff[i]! >= lo && eff[i]! <= hi && prices.add(eff[i]!));
  const grid = [...prices].sort((a, b) => (a < b ? -1 : 1));
  const better = yes.map((y, i) => (y && (buy[i] ? eff[i]! > price : eff[i]! < price) ? size[i]! : 0n));
  const at = yes.map((y, i) => (y && eff[i] === price ? size[i]! : 0n));
  const total = (xs: bigint[], side: boolean) => xs.reduce((a, x, i) => (buy[i] === side ? a + x : a), 0n);
  const claims = [total(better, true), total(better, false), total(at, true), total(at, false)];
  const first = [min(claims[0]!, volume), min(claims[1]!, volume)];
  const s1 = allocate(better, buy, [first[0]!, first[1]!]);
  const s2 = allocate(at, buy, [volume - first[0]!, volume - first[1]!]);
  const filled = s1.filled.map((f, i) => f + s2.filled[i]!);
  if (filled.some((f, i) => f !== ref.filled[i])) throw new Error("clearOutcomeCall: fills differ from the reference engine");

  const pad = (xs: bigint[]) => [...xs, ...Array<bigint>(GRID - xs.length).fill(0n)];
  let state: State = {
    shard: 0n,
    pStar: price,
    volume,
    gridLen: BigInt(grid.length),
    grid: pad(grid),
    claims,
    cutRem: [s1.cutRem[0], s1.cutRem[1], s2.cutRem[0], s2.cutRem[1]],
    cutIdx: [s1.cutIdx[0], s1.cutIdx[1], s2.cutIdx[0], s2.cutIdx[1]].map(BigInt),
    buyMass: pad([]),
    sellMass: pad([]),
    buyAbove: 0n,
    sellBelow: 0n,
    sums: Array<bigint>(8).fill(0n),
    feeSum: 0n,
    paid: 0n,
    received: 0n,
    out: [0n, 0n, 0n, 0n],
  };
  const shards = [];
  const outputs: { commitment: bigint; fill: bigint; residual: bigint }[] = [];
  for (let k = 0; k < count; k++) {
    const prev = state;
    const next: State = { ...prev, buyMass: [...prev.buyMass], sellMass: [...prev.sellMass], sums: [...prev.sums], out: [...prev.out], shard: prev.shard + 1n };
    const ins = { orders: [] as Record<string, bigint | boolean>[], grid_idx: [] as bigint[], bonus1: [] as boolean[], bonus2: [] as boolean[], commitments: [] as bigint[], fills: [] as bigint[], residuals: [] as bigint[] };
    for (let j = 0; j < SHARD; j++) {
      const i = k * SHARD + j;
      const o = orders[i];
      const e = eff[i]!;
      const sz = size[i]!;
      let g = 0;
      if (o && sz > 0n) {
        if (e >= lo && e <= hi) {
          g = grid.indexOf(e);
          (buy[i] ? next.buyMass : next.sellMass)[g]! += sz;
        } else if (e > hi && buy[i]) next.buyAbove += sz;
        else if (e < lo && !buy[i]) next.sellBelow += sz;
        const tier = better[i]! > 0n ? 0 : at[i]! > 0n ? 2 : -1;
        if (tier >= 0) next.sums[tier + (buy[i] ? 0 : 1)]! += sz;
      }
      next.sums[4 + (buy[i] ? 0 : 1)]! += s1.filled[i]!;
      next.sums[6 + (buy[i] ? 0 : 1)]! += s2.filled[i]!;
      ins.orders.push(
        o
          ? { owner: o.owner, salt: o.salt, side: BigInt(o.side), buy: o.buy, qty: o.qty, has_limit: o.hasLimit, limit_usd: o.limitUsd, lock: o.lock, label: o.label }
          : { owner: 0n, salt: 0n, side: 0n, buy: false, qty: 0n, has_limit: false, limit_usd: 0n, lock: 0n, label: 0n },
      );
      ins.grid_idx.push(BigInt(g));
      ins.bonus1.push(s1.bonus[i]!);
      ins.bonus2.push(s2.bonus[i]!);
      if (!o) {
        ins.commitments.push(0n);
        ins.fills.push(0n);
        ins.residuals.push(0n);
        outputs.push({ commitment: 0n, fill: 0n, residual: 0n });
        continue;
      }
      const q = filled[i]!;
      const { value, fee, fill, residual } = outcomeOutputs(o, c, q, price);
      next.feeSum += fee;
      if (o.buy) next.paid += value;
      else next.received += value;
      next.out[o.side * 2 + (o.buy ? 0 : 1)]! += q;
      const commitment = outcomeOrder(o, c.market);
      ins.commitments.push(commitment);
      ins.fills.push(fill);
      ins.residuals.push(residual);
      outputs.push({ commitment, fill, residual });
    }
    const last = k === count - 1;
    const totals = last ? [...next.out, next.paid, next.received] : Array<bigint>(6).fill(0n);
    shards.push({
      ...ins,
      prev: stateInputs(prev),
      p_idx: BigInt(last ? Math.max(0, grid.indexOf(price)) : 0),
      fee_blinding: c.feeBlinding,
      market: c.market,
      quote_token: c.quoteToken,
      quote_unit: c.quoteUnit,
      fee_bps: c.feeBps,
      p_star: price,
      crossed_qty: volume,
      fee_owner: c.feeOwner,
      fee_note: last ? margin(c, next.feeSum, c.feeOwner, c.feeBlinding, FEE_LABEL) : 0n,
      state_in: k === 0 ? 0n : stateHash(prev),
      state_out: stateHash(next),
      last,
      totals,
    });
    state = next;
  }
  const sets = (state.paid - state.received) / ONE; // complete sets the call creates (negative: merged)
  return { pStar: price, volume, filled, outputs, totals: [...state.out, state.paid, state.received], sets, shards };
}

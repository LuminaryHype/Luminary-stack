// Sharded V2 call auctions: clears a call with V1's reference engine (src/server/luminary/engine/clearing.ts) and splits
// it into the shard witnesses of circuits_v2/auction_clear_v2, with the running state hashed exactly as the circuit does.
import { allocate, buyCost, clearAuction, sellProceeds, type ClearOrder } from "../../server/luminary/engine/clearing";
import { FEE_LABEL, H, blind } from "../protocol";
import { NOTE_KIND, noteV2, orderV2 } from "./notes";

export const SHARD = 64; // circuits_v2/auction_clear_v2 N
export const SHARDS = 4; // its SHARDS: the most shards in a call
export const GRID = SHARDS * SHARD + 2; // its K
const TAG_STATE = 11n;
const A = NOTE_KIND.Asset;

export interface OrderV2 {
  owner: bigint;
  salt: bigint;
  buy: boolean;
  qty: bigint;
  hasLimit: boolean;
  limitUsd: bigint;
  roll: boolean;
  rollsLeft: bigint;
  lock: bigint;
  label: bigint;
}

export interface CallV2 {
  asset: bigint;
  unit: bigint;
  quoteToken: bigint;
  quoteUnit: bigint;
  refUsd: bigint;
  capBps: bigint;
  quoteUsd: bigint;
  feeBps: bigint;
  feeOwner: bigint;
  feeBlinding: bigint;
  rollAllowed: boolean;
}

export interface State {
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
}

/** The circuit's hash_state. */
export const stateHash = (s: State) =>
  H(
    TAG_STATE,
    s.shard,
    s.pStar,
    s.volume,
    s.gridLen,
    ...s.claims,
    ...s.cutRem,
    ...s.cutIdx,
    ...s.sums,
    s.buyAbove,
    s.sellBelow,
    s.feeSum,
    s.paid,
    s.received,
    ...s.grid,
    ...s.buyMass,
    ...s.sellMass,
  );

export const commitOrder = (o: OrderV2, asset: bigint) =>
  orderV2(A, o.owner, asset, o.buy, o.qty, o.hasLimit, o.limitUsd, o.roll, o.rollsLeft, o.lock, o.salt, o.label);

const toClear = (o: OrderV2 | null): ClearOrder | null =>
  o && { buy: o.buy, qty: o.qty, hasLimit: o.hasLimit, limitUsd: o.limitUsd, lock: o.lock, plain: true };
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * Clears `slots` (slot order, null = empty) as one call and returns each shard's circuit inputs. `pStar` overrides the
 * price (tests only: it builds honest fills at a price V1 would not choose, which the last shard must refuse).
 */
export function shardCall(slots: (OrderV2 | null)[], call: CallV2, pStar?: bigint) {
  const count = Math.max(1, Math.ceil(slots.length / SHARD));
  if (count > SHARDS) throw new Error(`shardCall: at most ${SHARDS * SHARD} orders in a call`);
  const orders = [...slots, ...Array<null>(count * SHARD - slots.length).fill(null)];
  const p = { refUsd: call.refUsd, capBps: call.capBps, quoteUsd: call.quoteUsd, feeBps: call.feeBps };
  const ref = clearAuction(orders.map(toClear), p);
  const { lo, hi, eff, size } = ref;
  const buy = orders.map((o) => o?.buy ?? false);

  // the grid: both band edges and every in-band effective limit, strictly increasing
  const prices = new Set<bigint>([lo, hi]);
  orders.forEach((o, i) => o && size[i]! > 0n && eff[i]! >= lo && eff[i]! <= hi && prices.add(eff[i]!));
  const grid = [...prices].sort((a, b) => (a < b ? -1 : 1));
  const price = pStar ?? ref.pStar;
  let volume = ref.volume;
  if (pStar !== undefined) {
    let d = 0n;
    let s = 0n;
    orders.forEach((o, i) => o && (o.buy ? eff[i]! >= pStar && (d += size[i]!) : eff[i]! <= pStar && (s += size[i]!)));
    volume = min(d, s);
  }

  // fills at the price: strictly better first, then the orders at it (V1's rule, against the whole call)
  const better = orders.map((o, i) => (o && (o.buy ? eff[i]! > price : eff[i]! < price) ? size[i]! : 0n));
  const at = orders.map((o, i) => (o && eff[i] === price ? size[i]! : 0n));
  const total = (xs: bigint[], side: boolean) => xs.reduce((a, x, i) => (buy[i] === side ? a + x : a), 0n);
  const claims = [total(better, true), total(better, false), total(at, true), total(at, false)];
  const first = [min(claims[0]!, volume), min(claims[1]!, volume)];
  const s1 = allocate(better, buy, [first[0]!, first[1]!]);
  const s2 = allocate(at, buy, [volume - first[0]!, volume - first[1]!]);
  const filled = s1.filled.map((f, i) => f + s2.filled[i]!);
  /** Each slot's outputs as openings (what its owner needs to spend them): the fill, and the refund unless it rolled. */
  const outputs: ({ fill: { asset: bigint; amount: bigint; blinding: bigint }; refund: { asset: bigint; amount: bigint; blinding: bigint } | null } | null)[] = orders.map(() => null);
  if (pStar === undefined && filled.some((f, i) => f !== ref.filled[i])) throw new Error("shardCall: fills differ from the reference engine");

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
  };

  const shards = [];
  for (let k = 0; k < count; k++) {
    const prev = state;
    const next: State = { ...prev, buyMass: [...prev.buyMass], sellMass: [...prev.sellMass], sums: [...prev.sums], shard: prev.shard + 1n };
    const ins = {
      orders: [] as Record<string, bigint | boolean>[],
      grid_idx: [] as bigint[],
      bonus1: [] as boolean[],
      bonus2: [] as boolean[],
      commitments: [] as bigint[],
      fills: [] as bigint[],
      residuals: [] as bigint[],
      rolls: [] as boolean[],
    };
    for (let j = 0; j < SHARD; j++) {
      const i = k * SHARD + j;
      const o = orders[i];
      const e = eff[i]!;
      const sz = size[i]!;
      let g = 0;
      if (o && sz > 0n) {
        if (e >= lo && e <= hi) {
          g = grid.indexOf(e);
          (o.buy ? next.buyMass : next.sellMass)[g]! += sz;
        } else if (e > hi && o.buy) next.buyAbove += sz;
        else if (e < lo && !o.buy) next.sellBelow += sz;
        const tier = better[i]! > 0n ? 0 : at[i]! > 0n ? 2 : -1;
        if (tier >= 0) next.sums[tier + (o.buy ? 0 : 1)]! += sz;
      }
      next.sums[4 + (buy[i] ? 0 : 1)]! += s1.filled[i]!;
      next.sums[6 + (buy[i] ? 0 : 1)]! += s2.filled[i]!;
      ins.orders.push(
        o
          ? { owner: o.owner, salt: o.salt, buy: o.buy, qty: o.qty, has_limit: o.hasLimit, limit_usd: o.limitUsd, roll: o.roll, rolls_left: o.rollsLeft, lock: o.lock, label: o.label }
          : { owner: 0n, salt: 0n, buy: false, qty: 0n, has_limit: false, limit_usd: 0n, roll: false, rolls_left: 0n, lock: 0n, label: 0n },
      );
      ins.grid_idx.push(BigInt(g));
      ins.bonus1.push(s1.bonus[i]!);
      ins.bonus2.push(s2.bonus[i]!);
      if (!o) {
        ins.commitments.push(0n);
        ins.fills.push(0n);
        ins.residuals.push(0n);
        ins.rolls.push(false);
        continue;
      }
      const q = filled[i]!;
      const rest = o.qty - q;
      const roll = rest > 0n && o.roll && o.rollsLeft > 0n && call.rollAllowed;
      let got: { asset: bigint; amount: bigint; blinding: bigint };
      let left: bigint;
      if (o.buy) {
        const { pay, fee } = buyCost(q, price, call.quoteUsd, call.feeBps);
        next.paid += pay;
        next.feeSum += fee;
        got = { asset: call.asset, amount: q * call.unit, blinding: blind(o.salt, 0n) };
        left = o.lock - pay - fee;
      } else {
        const { proceeds, fee } = sellProceeds(q, price, call.quoteUsd, call.feeBps);
        next.received += proceeds;
        next.feeSum += fee;
        got = { asset: call.quoteToken, amount: (proceeds - fee) * call.quoteUnit, blinding: blind(o.salt, 0n) };
        left = o.lock - q;
      }
      const fill = noteV2(A, got.asset, got.amount, 0n, o.owner, got.blinding, o.label);
      const residual = roll
        ? orderV2(A, o.owner, call.asset, o.buy, rest, o.hasLimit, o.limitUsd, o.roll, o.rollsLeft - 1n, left, blind(o.salt, 2n), o.label)
        : noteV2(A, o.buy ? call.quoteToken : call.asset, left * (o.buy ? call.quoteUnit : call.unit), 0n, o.owner, blind(o.salt, 1n), o.label);
      outputs[i] = {
        fill: got,
        refund: roll ? null : { asset: o.buy ? call.quoteToken : call.asset, amount: left * (o.buy ? call.quoteUnit : call.unit), blinding: blind(o.salt, 1n) },
      };
      ins.commitments.push(commitOrder(o, call.asset));
      ins.fills.push(fill);
      ins.residuals.push(residual);
      ins.rolls.push(roll);
    }
    const last = k === count - 1;
    const fees = next.feeSum + next.paid - next.received;
    shards.push({
      ...ins,
      prev,
      p_idx: BigInt(last ? Math.max(0, grid.indexOf(price)) : 0),
      fee_blinding: call.feeBlinding,
      asset: call.asset,
      unit: call.unit,
      quote_token: call.quoteToken,
      quote_unit: call.quoteUnit,
      ref_usd: call.refUsd,
      cap_bps: call.capBps,
      quote_usd: call.quoteUsd,
      fee_bps: call.feeBps,
      p_star: price,
      crossed_qty: volume,
      fee_owner: call.feeOwner,
      fee_note: last ? noteV2(A, call.quoteToken, fees * call.quoteUnit, 0n, call.feeOwner, call.feeBlinding, FEE_LABEL) : 0n,
      roll_allowed: call.rollAllowed,
      state_in: k === 0 ? 0n : stateHash(prev),
      state_out: stateHash(next),
      last,
    });
    state = next;
  }
  return { reference: ref, filled, pStar: price, volume, shards, outputs };
}

/** circuits_v2/auction_clear_v2 State as Prover.toml takes it. */
export const stateInputs = (s: State) => ({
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
});

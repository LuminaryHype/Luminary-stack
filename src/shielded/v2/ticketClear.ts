// Leveraged calls (Capped Tickets, mmBps = 0; margin perps, mmBps = maintenance): the reference clearing (the rules of
// circuits_v2/ticket_clear_v2) and the shard witnesses, with the running state hashed exactly as the circuit does.
import { allocate } from "../../server/luminary/engine/clearing";
import { H, blind } from "../protocol";
import { NOTE_KIND, noteV2, orderV2 } from "./notes";
import { liqBucket, liqLevel, ticketAux, ticketValue, withinLeverage } from "./tickets";

export const SHARD = 64;
export const SHARDS = 4;
const TAG_STATE = 15n;
const TAG_CLOSE = 14n;
const TWO_128 = 1n << 128n;

export interface TicketOrder {
  owner: bigint;
  salt: bigint;
  label: bigint;
  close: boolean;
  long: boolean;
  qty: bigint;
  limitUsd: bigint; // open
  margin: bigint; // quote micro-units
  entryPx: bigint; // close
  paid0: [bigint, bigint]; // close
  bucket: bigint; // close
  gen: bigint; // close
}

export interface TicketCall {
  market: bigint;
  quoteToken: bigint;
  quoteUnit: bigint;
  refPx: bigint;
  step: bigint;
  maxLevX10: bigint;
  mmBps: bigint; // maintenance margin: 0 for Capped Tickets
  paid: [bigint, bigint];
}

export const ticketNote = (market: bigint, long: boolean, qty: bigint, entryPx: bigint, margin: bigint, paid0: [bigint, bigint], bucket: bigint, gen: bigint, owner: bigint, blinding: bigint, label: bigint) =>
  noteV2(NOTE_KIND.Ticket, market, margin, ticketAux(long, qty, entryPx, paid0, bucket, gen), owner, blinding, label);

export const closeOrder = (o: TicketOrder, market: bigint) =>
  H(TAG_CLOSE, o.owner, market, BigInt(o.long), o.qty, o.entryPx, o.margin, o.paid0[0], o.paid0[1], o.bucket, o.gen, o.salt, o.label);

export const commitTicketOrder = (o: TicketOrder, market: bigint) =>
  o.close ? closeOrder(o, market) : orderV2(NOTE_KIND.Ticket, o.owner, market, o.long, o.qty, true, o.limitUsd, false, 0n, o.margin, o.salt, o.label);

/** A new ticket's public bucket, as the circuit packs it. */
export const tag = (long: boolean, bucket: bigint) => 1n + bucket + (long ? TWO_128 : 0n);

/** Buys and sells: open longs and closes of shorts buy; eligibility as the circuit's. */
export function eligibility(slots: (TicketOrder | null)[], call: TicketCall, dead: boolean[]) {
  const buy = slots.map((o) => (o ? (o.close ? !o.long : o.long) : false));
  const size = slots.map((o, i) => {
    if (!o) return 0n;
    if (o.close) return dead[i] ? 0n : o.qty;
    const meets = o.long ? o.limitUsd >= call.refPx : o.limitUsd <= call.refPx;
    const level = liqLevel(o.long, o.qty, call.refPx, o.margin, call.mmBps);
    const room = o.long ? level + 2n * call.step <= call.refPx : level >= call.refPx + 2n * call.step;
    return meets && withinLeverage(o.qty, call.refPx, o.margin, call.maxLevX10) && room ? o.qty : 0n;
  });
  const total = (side: boolean) => size.reduce((a, s, i) => (buy[i] === side ? a + s : a), 0n);
  return { buy, size, b: total(true), s: total(false) };
}

/**
 * Clears a ticket call: `fill(netBuy, netAbs)` is what CoreDesk filled of the net (and its average price); `gen` gives the
 * current generation of a bucket. Returns every slot's outputs and each shard's circuit inputs.
 */
export function clearTicketCall(
  slots: (TicketOrder | null)[],
  call: TicketCall,
  fill: (netBuy: boolean, netAbs: bigint) => { filledAbs: bigint; avgPx: bigint },
  dead: boolean[] = [],
  gen: (long: boolean, bucket: bigint) => bigint = () => 0n,
) {
  const count = Math.max(1, Math.ceil(slots.length / SHARD));
  if (count > SHARDS) throw new Error(`clearTicketCall: at most ${SHARDS * SHARD} orders in a call`);
  const orders = [...slots, ...Array<null>(count * SHARD - slots.length).fill(null)];
  const deadAll = orders.map((_, i) => dead[i] ?? false);
  const { buy, size, b, s } = eligibility(orders, call, deadAll);
  const netBuy = b > s;
  const netAbs = netBuy ? b - s : s - b;
  const { filledAbs, avgPx } = netAbs === 0n ? { filledAbs: 0n, avgPx: 0n } : fill(netBuy, netAbs);
  if (filledAbs > netAbs) throw new Error("clearTicketCall: CoreDesk filled more than the net");
  const crossed = b < s ? b : s;
  const denom = crossed + filledAbs;
  const p = denom === 0n ? call.refPx : (crossed * call.refPx + filledAbs * avgPx) / denom;
  const targets: [bigint, bigint] = b > s ? [crossed + filledAbs, s] : s > b ? [b, crossed + filledAbs] : [b, s];
  const split = allocate(size, buy, targets);

  const A = NOTE_KIND.Margin;
  const out = orders.map((o, i) => {
    const none = { commitment: 0n, fill: 0n, residual: 0n, newTag: 0n, newGen: 0n, payout: 0n, released: 0n };
    if (!o) return none;
    const q = split.filled[i]!;
    const mq = (o.margin * q) / o.qty;
    const commitment = commitTicketOrder(o, call.market);
    if (o.close) {
      if (deadAll[i]) {
        // liquidated while resting: the position comes back unchanged, for its remainder claim
        return { ...none, commitment, residual: ticketNote(call.market, o.long, o.qty, o.entryPx, o.margin, o.paid0, o.bucket, o.gen, o.owner, blind(o.salt, 1n), o.label) };
      }
      const payout = ticketValue(o.long, q, o.entryPx, mq, o.paid0, p, call.paid);
      return {
        ...none,
        commitment,
        payout,
        released: mq,
        fill: noteV2(A, call.quoteToken, payout * call.quoteUnit, 0n, o.owner, blind(o.salt, 0n), o.label),
        residual: q < o.qty ? ticketNote(call.market, o.long, o.qty - q, o.entryPx, o.margin - mq, o.paid0, o.bucket, o.gen, o.owner, blind(o.salt, 1n), o.label) : 0n,
      };
    }
    const residual = noteV2(A, call.quoteToken, (o.margin - mq) * call.quoteUnit, 0n, o.owner, blind(o.salt, 1n), o.label);
    if (q === 0n) return { ...none, commitment, residual };
    const bucket = liqBucket(o.long, q, p, mq, call.step, call.mmBps);
    const g = gen(o.long, bucket);
    return { ...none, commitment, fill: ticketNote(call.market, o.long, q, p, mq, call.paid, bucket, g, o.owner, blind(o.salt, 0n), o.label), residual, newTag: tag(o.long, bucket), newGen: g };
  });

  let state = { shard: 0n, claims: [b, s], cutRem: [split.cutRem[0], split.cutRem[1]], cutIdx: [BigInt(split.cutIdx[0]), BigInt(split.cutIdx[1])], sums: [0n, 0n, 0n, 0n, 0n, 0n] };
  const hashState = (st: typeof state) => H(TAG_STATE, st.shard, ...st.claims, ...st.cutRem, ...st.cutIdx, ...st.sums);
  const empty = { owner: 0n, salt: 0n, label: 0n, close: false, long: false, qty: 0n, limit_usd: 0n, margin: 0n, entry_px: 0n, paid0: [0n, 0n], bucket: 0n, gen: 0n };
  const shards = [];
  for (let k = 0; k < count; k++) {
    const prev = state;
    const next = { ...prev, sums: [...prev.sums], shard: prev.shard + 1n };
    const idx = [...Array(SHARD).keys()].map((j) => k * SHARD + j);
    for (const i of idx) {
      next.sums[buy[i] ? 0 : 1]! += size[i]!;
      next.sums[buy[i] ? 2 : 3]! += split.filled[i]!;
      next.sums[4]! += out[i]!.payout;
      next.sums[5]! += out[i]!.released;
    }
    const last = k === count - 1;
    shards.push({
      orders: idx.map((i) => {
        const o = orders[i];
        return o
          ? { owner: o.owner, salt: o.salt, label: o.label, close: o.close, long: o.long, qty: o.qty, limit_usd: o.limitUsd, margin: o.margin, entry_px: o.entryPx, paid0: o.paid0, bucket: o.bucket, gen: o.gen }
          : empty;
      }),
      bonus: idx.map((i) => split.bonus[i]!),
      prev: { shard: prev.shard, claims: prev.claims, cut_rem: prev.cutRem, cut_idx: prev.cutIdx, sums: prev.sums },
      market: call.market,
      quote_token: call.quoteToken,
      quote_unit: call.quoteUnit,
      ref_px: call.refPx,
      step: call.step,
      max_lev_x10: call.maxLevX10,
      mm_bps: call.mmBps,
      paid: call.paid,
      net_buy: netBuy,
      net_abs: netAbs,
      filled_abs: filledAbs,
      avg_px: avgPx,
      commitments: idx.map((i) => out[i]!.commitment),
      fills: idx.map((i) => out[i]!.fill),
      residuals: idx.map((i) => out[i]!.residual),
      new_tags: idx.map((i) => out[i]!.newTag),
      new_gens: idx.map((i) => out[i]!.newGen),
      dead: idx.map((i) => deadAll[i]!),
      state_in: k === 0 ? 0n : hashState(prev),
      state_out: hashState(next),
      last,
      payouts: last ? next.sums[4]! : 0n,
      released: last ? next.sums[5]! : 0n,
    });
    state = next;
  }
  const payouts = out.reduce((a, x) => a + x.payout, 0n);
  const released = out.reduce((a, x) => a + x.released, 0n);
  return { b, s, netBuy, netAbs, filledAbs, avgPx, p, filled: split.filled, out, shards, payouts, released };
}

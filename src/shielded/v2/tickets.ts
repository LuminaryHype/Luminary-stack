// Capped Tickets in TypeScript: the same aux, bucket and value as circuits_v2/notes/src/tickets.nr.
import { H } from "../protocol";

const TAG_TICKET_AUX = 12n;
const MICRO = 1_000_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export const ticketAux = (long: boolean, qty: bigint, entryPx: bigint, paid0: [bigint, bigint], bucket: bigint, gen: bigint) =>
  H(TAG_TICKET_AUX, BigInt(long), qty, entryPx, paid0[0], paid0[1], bucket, gen);

const BPS = 10_000n;

/** Where the value falls to `mmBps` of notional, rounded towards entry (0 = a fully covered long). */
export function liqLevel(long: boolean, qty: bigint, entryPx: bigint, margin: bigint, mmBps: bigint) {
  const cushion = (margin * MICRO) / qty;
  if (long) return cushion >= entryPx ? 0n : ceilDiv((entryPx - cushion) * BPS, BPS - mmBps);
  return ((entryPx + cushion) * BPS) / (BPS + mmBps);
}

/** A long is liquidated at or below bucket · step, a short at or above it; 0 = a fully covered long, never. */
export function liqBucket(long: boolean, qty: bigint, entryPx: bigint, margin: bigint, step: bigint, mmBps = 0n) {
  const level = liqLevel(long, qty, entryPx, margin, mmBps);
  return long ? ceilDiv(level, step) : level / step;
}

/** Margin plus gains minus losses at `exitPx`, never below zero; gains round down, losses up. */
export function ticketValue(long: boolean, qty: bigint, entryPx: bigint, margin: bigint, paid0: [bigint, bigint], exitPx: bigint, paid: [bigint, bigint]) {
  const up = exitPx > entryPx;
  const moved = up ? exitPx - entryPx : entryPx - exitPx;
  const favourable = up === long;
  const mine = long ? paid[0] - paid0[0] : paid[1] - paid0[1];
  const theirs = long ? paid[1] - paid0[1] : paid[0] - paid0[0];
  const gains = margin + (favourable ? (qty * moved) / MICRO : 0n) + (qty * theirs) / MICRO;
  const losses = (favourable ? 0n : ceilDiv(qty * moved, MICRO)) + ceilDiv(qty * mine, MICRO);
  return gains > losses ? gains - losses : 0n;
}

/** A position's profit or loss if it closed at `px` with funding at `paid` (TicketDesk.paid): its value minus its margin,
 *  so funding paid and received counts, and a loss never exceeds the margin. */
export const pnlAt = (p: { long: boolean; qty: bigint; entryPx: bigint; margin: bigint; paid0: [bigint, bigint] }, px: bigint, paid: [bigint, bigint]) =>
  ticketValue(p.long, p.qty, p.entryPx, p.margin, p.paid0, px, paid) - p.margin;

/** How far `px` may move against a position before its liquidation level `liq`, as a fraction of `px` (below 0: past
 *  it); null for a fully covered long (level 0), which is never liquidated. */
export const liqDistance = (long: boolean, liq: bigint, px: number) =>
  long && liq === 0n ? null : (long ? px - Number(liq) / 1e6 : Number(liq) / 1e6 - px) / px;

export const withinLeverage = (qty: bigint, entryPx: bigint, margin: bigint, maxLevX10: bigint) => ((qty * entryPx) / MICRO) * 10n <= margin * maxLevX10;

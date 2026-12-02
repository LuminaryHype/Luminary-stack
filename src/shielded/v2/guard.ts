// Liquidation guard (V2): how close each of your Capped Tickets and perps is to liquidation, worked out on your device
// from your own position (the opening terms your notes hold) and the public price; nothing about the position leaves it.
// A ticket is liquidated when the reference reaches its bucket's edge (bucket · step, fixed at opening: TicketBook), so
// the guard measures the distance to that edge; its value now (margin, the move, the funding since opening) uses the
// circuit's own rule (ticketValue). A bucket liquidated since opening (its generation moved on) is final.
import { ticketValue } from "./tickets";

export interface Position {
  name: string; // what the user calls it, e.g. "BTC long"
  long: boolean;
  qty: bigint; // micro-units
  entryPx: bigint; // micro-USD
  margin: bigint; // micro-USD
  paid0: [bigint, bigint]; // the funding indexes at opening
  bucket: bigint;
  step: bigint; // the market's grid
}

export type Status = "safe" | "watch" | "danger" | "liquidated";

/** Distance from `px` to the position's liquidation edge, its value and P&L now, and how worried to be. */
export function guard(p: Position, o: { px: bigint; paid: [bigint, bigint]; warnBps?: bigint; dangerBps?: bigint; deadGen?: boolean }) {
  const edge = p.bucket * p.step;
  const warn = o.warnBps ?? 1000n; // 10%
  const danger = o.dangerBps ?? 300n; // 3%
  const reached = edge !== 0n && (p.long ? o.px <= edge : o.px >= edge);
  // signed: how far the price can still move against the position before the edge, as a fraction of the price
  const room = edge === 0n ? null : Number(p.long ? o.px - edge : edge - o.px) / Number(o.px);
  const roomBps = room === null ? null : BigInt(Math.floor(room * 10_000));
  const status: Status =
    o.deadGen || reached ? "liquidated" : roomBps === null || roomBps > warn ? "safe" : roomBps > danger ? "watch" : "danger";
  const value = status === "liquidated" ? 0n : ticketValue(p.long, p.qty, p.entryPx, p.margin, p.paid0, o.px, o.paid);
  return { edge, room, status, value, pnl: value - p.margin, leverage: Number((p.qty * p.entryPx) / 1_000_000n) / Number(p.margin) };
}

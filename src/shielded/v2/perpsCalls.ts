// The perps page's call history: past calls of the ticket desk (TicketDesk.sol), read from its events alone, so one log
// query (served by our HyperEVM log index) gives the whole table. All of it is public on chain already: a call's
// reference price, its net (buys minus sells, which Luminary hedges on HyperCore in public) and the hedge's fill. No
// order's size or side is in it beyond the net, which is a lone order's own side and size. A call needs the market's
// minParticipants orders (1 on mainnet: the desk is the other side) or it is voided (nothing fills; each order can be
// taken back). Also the countdown to a market's next call.
import { Interface, type Log } from "ethers";

export const CALL_EVENTS = new Interface([
  "event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime)",
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bool close, bytes sealedOrder)",
  "event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled)",
  "event CallHedged(uint256 indexed id, int256 net, uint256 intent)",
  "event CallSettled(uint256 indexed id, uint256 refPx, uint256 netAbs, uint256 filledAbs, uint256 avgPx, uint256 payouts, uint256 released, bytes notes)",
  "event CallVoided(uint256 indexed id)",
]);
/** topic0 of every event above: one OR-filter for eth_getLogs. */
export const CALL_TOPICS = CALL_EVENTS.fragments.flatMap((f) => ("topicHash" in f ? [f.topicHash as string] : []));

export interface PastCall {
  id: number;
  market: number;
  callTime: number; // unix seconds
  status: "settled" | "voided" | "settling";
  orders: number | null; // orders it filled (settled calls only)
  refPx: number | null; // USD, the price every order in it filled at
  net: number | null; // asset units, buys minus sells (> 0: net buy)
  hedged: number | null; // asset units filled on HyperCore
  hedgePx: number | null; // USD, the hedge's average price
}

const MICRO = 1e6; // prices are micro-USD, sizes micro-units of the asset (TicketDesk, CoreDesk)

/** The calls among `logs` whose time has passed, newest first, at most `limit`. */
export function pastCalls(logs: Log[], now: number, limit = 20): PastCall[] {
  const by = new Map<number, PastCall>();
  const sorted = [...logs].sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
  for (const l of sorted) {
    const e = CALL_EVENTS.parseLog(l);
    if (!e) continue;
    const id = Number(e.args.id);
    let c = by.get(id);
    if (!c) {
      c = { id, market: 0, callTime: 0, status: "settling", orders: 0, refPx: null, net: null, hedged: null, hedgePx: null };
      by.set(id, c);
    }
    switch (e.name) {
      case "CallScheduled":
        c.market = Number(e.args.market);
        c.callTime = Number(e.args.callTime);
        break;
      case "OrderResting":
        c.orders!++;
        break;
      case "OrderReclaimed":
        if (c.status === "settling") c.orders!--;
        break;
      case "CallHedged":
        c.net = Number(e.args.net) / MICRO;
        break;
      case "CallSettled":
        c.status = "settled";
        c.refPx = Number(e.args.refPx) / MICRO;
        c.net ??= Number(e.args.netAbs) / MICRO;
        c.hedged = Number(e.args.filledAbs) / MICRO;
        c.hedgePx = Number(e.args.avgPx) ? Number(e.args.avgPx) / MICRO : null;
        break;
      case "CallVoided":
        c.status = "voided";
        break;
    }
  }
  return [...by.values()]
    .filter((c) => c.callTime && c.callTime <= now) // scheduled inside the window, and due
    .map((c) => (c.status === "settled" ? c : { ...c, orders: null }))
    .sort((a, b) => b.callTime - a.callTime || b.id - a.id)
    .slice(0, limit);
}

/**
 * When a market's next call is: the scheduled one's time, or (between one call and the keeper scheduling the next) the
 * next multiple of the market's interval, the time the keeper schedules calls at.
 */
export function nextCallAt(scheduled: number | null, interval: number, now: number) {
  if (scheduled && scheduled > now) return { at: scheduled, scheduled: true };
  return { at: (Math.floor(now / interval) + 1) * interval, scheduled: false };
}

/** A call left settling this long after its time means the keeper is behind (it settles within minutes when running). */
export const LATE_AFTER = 1200;
/** Grace past a missed call slot before the market counts as paused (the keeper schedules each call before its slot). */
export const PAUSED_AFTER = 300;

/**
 * Whether the keeper is running a market's calls, from public events alone: "paused" when nothing is scheduled ahead
 * and the last call it scheduled is more than a slot (plus grace) in the past, "late" when a past call is still
 * settling well after its time, otherwise "running". `lastCall` is the latest call time ever scheduled for the market,
 * `settlingSince` the time of its oldest call still settling (null if none).
 */
export function keeperState(lastCall: number | null, settlingSince: number | null, interval: number, now: number) {
  if (lastCall === null || (lastCall <= now && now - lastCall > interval + PAUSED_AFTER)) return "paused" as const;
  if (settlingSince !== null && now - settlingSince > LATE_AFTER) return "late" as const;
  return "running" as const;
}

/** "4:05", or "1:02:03" past an hour; "0:00" once due. */
export function clock(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  const [h, m, r] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
  const two = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(r)}` : `${m}:${two(r)}`;
}

/** TicketDesk.SETTLE_DEADLINE: a pinned call nobody settled within it can be abandoned (voided) by anyone. */
export const SETTLE_DEADLINE = 7200;
/** A cancel is refused this close to the call time: the proof and the relayed transaction must land before it. */
export const CANCEL_LEAD = 120;

/**
 * How an order still in call `c` can be taken back at `now` (TicketDesk.reclaim): "cancel" while the call collects
 * (not too close to its time), "reclaim" once it was voided, "abandon" (void it first, then reclaim) once it was pinned
 * and nobody settled it within the deadline; null otherwise (settled, or waiting for its settlement).
 */
export function takeBack(c: { settled: boolean; voided: boolean; pinnedAt: number; callTime: number }, now: number) {
  if (c.settled) return null;
  if (c.voided) return "reclaim" as const;
  if (!c.pinnedAt) return now < c.callTime - CANCEL_LEAD ? ("cancel" as const) : null;
  return now >= c.pinnedAt + SETTLE_DEADLINE ? ("abandon" as const) : null;
}

/** A stop and a take-profit (USD) set on a position in this browser; the page watches the mark for them. */
export type Exit = { stop?: number; take?: number };

/** Which exit the mark has reached, if any: the stop (against the position) or the take-profit (for it). */
export function exitHit(long: boolean, mark: number, e: Exit) {
  if (e.stop && (long ? mark <= e.stop : mark >= e.stop)) return "stop" as const;
  if (e.take && (long ? mark >= e.take : mark <= e.take)) return "take" as const;
  return null;
}

/** Why an exit cannot be set at `mark`, or null: a long's stop sits below the mark and its take-profit above (a short's
 *  the other way), so neither fires the moment it is saved. */
export function exitProblem(long: boolean, mark: number, e: Exit) {
  if (e.stop !== undefined && !(e.stop > 0 && (long ? e.stop < mark : e.stop > mark))) return `the stop must be ${long ? "below" : "above"} the mark`;
  if (e.take !== undefined && !(e.take > 0 && (long ? e.take > mark : e.take < mark))) return `the take-profit must be ${long ? "above" : "below"} the mark`;
  return null;
}

/** A position's key across a take-back, a margin change or a partial close (each makes a new note): market, side, entry
 *  and the funding indexes it entered at, none of which those change. */
export const positionKey = (p: { market: number; long: boolean; entryPx: bigint; paid0: [bigint, bigint] }) =>
  `${p.market}:${p.long ? "L" : "S"}:${p.entryPx}:${p.paid0[0]}:${p.paid0[1]}`;

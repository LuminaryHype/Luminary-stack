// Fairness watch for V2. Only spot calls on PoolV2 can leave an order out: the scheduler sets `excluded` (one bit per
// slot) for orders whose sealed copy does not open, they clear to nothing and their owners reclaim. Every other desk
// (SpotDeskH, TicketDesk, SquareDesk, OutcomeDesk) proves every slot of the call, so it cannot drop an order: an order
// that does not open blocks the call, which is then abandoned and every order reclaimed. Each order past its call gets a
// verdict, the same words as V1's (src/shielded/ledger.ts verdictOf).
import type { SettleCircuit } from "./verify";

/** Which settling circuits let the operator leave an order out. */
export const CAN_LEAVE_OUT: Record<SettleCircuit, boolean> = {
  auction_clear_v2: true,
  spot_clear_h: false,
  ticket_clear_v2: false,
  square_clear: false,
  outcome_cross: false,
};

/** The slots a settlement left out: set in `excluded` and holding an order. */
export const leftOutSlots = (list: (bigint | string)[], excluded: bigint) =>
  list.flatMap((c, i) => (BigInt(c) !== 0n && ((excluded >> BigInt(i)) & 1n) === 1n ? [i] : []));

/** A settled call's fairness line: how many orders, which were left out, and whether this desk could leave any out. */
export function fairnessOf(circuit: SettleCircuit, list: (bigint | string)[], excluded = 0n) {
  const orders = list.filter((c) => BigInt(c) !== 0n).length;
  const out = CAN_LEAVE_OUT[circuit] ? leftOutSlots(list, excluded) : [];
  if (!CAN_LEAVE_OUT[circuit] && excluded !== 0n) throw new Error(`${circuit} cannot leave orders out`);
  return {
    orders,
    leftOut: out,
    canLeaveOut: CAN_LEAVE_OUT[circuit],
    summary: !CAN_LEAVE_OUT[circuit]
      ? `All ${orders} orders went through the proof: this desk cannot leave an order out.`
      : out.length
        ? `${out.length} of ${orders} orders left out (slot${out.length > 1 ? "s" : ""} ${out.join(", ")}): they cleared to nothing and their owners reclaim their locks.`
        : `None: all ${orders} orders went through the proof.`,
  };
}

/** What a call did with one of your orders, once it is past it (null while it still waits). */
export function verdictOf(o: { qty: bigint; filled: bigint; rolled?: boolean; leftOut?: boolean; voided?: boolean; settled: boolean }): string | null {
  if (o.leftOut) return "left out by the settlement";
  if (o.voided) return "call voided";
  if (!o.settled) return null;
  if (o.filled === 0n) return o.rolled ? "not crossed, rolled" : "not crossed";
  if (o.filled < o.qty) return o.rolled ? "partly filled, rest rolled" : "partly filled";
  return "filled";
}

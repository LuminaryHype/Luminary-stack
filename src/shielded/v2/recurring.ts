// Recurring orders (V2): "buy 0.1 UETH at most $2,600, in each of the next 4 calls", set up once. With no new circuit or
// contract: one sealed order per upcoming scheduled call, all proven now, each from its own note and bound by its proof
// to its call (order_validity_v2's context carries the call id), handed to a keeper that places each before its call.
// The keeper can change nothing (call, note, order and sealed copy are all bound by the proof); it can only place an
// order or not, and an order it never places leaves its note unspent and the user's. Unlike rolling (an unfilled
// remainder carried into the next call), every call gets a fresh order, filled or not.
// Needs one note per call: splitSteps plans the self-transfers that cut one note into them.
import { blind } from "../protocol";
import { type Built, type OwnedNote, V2Account } from "./sdk";

export interface RecurringTerms {
  asset: bigint;
  unit: bigint;
  quoteToken: bigint;
  quoteUnit: bigint;
  buy: boolean;
  qty: bigint;
  limitUsd?: bigint;
  lock: bigint;
  minLock: [bigint, bigint];
  salt: bigint;
}

/** A scheduled call an order can be placed in: its id, and the placement context the pool binds (placementContext). */
export interface UpcomingCall {
  id: bigint;
  context: bigint;
}

/** What one order of `t` takes from its note, in the note's base units. */
export const lockOf = (t: RecurringTerms) => t.lock * (t.buy ? t.quoteUnit : t.unit);

/**
 * One sealed order per call, each spending its own note (the smallest notes that cover the lock, so larger ones stay
 * free), each with its own salt so no two commitments, nullifiers or change notes repeat.
 */
export function recurringOrders(secret: bigint, leaves: bigint[], notes: OwnedNote[], calls: UpcomingCall[], t: RecurringTerms): Built[] {
  if (!calls.length) throw new Error("no calls to place in");
  if (new Set(calls.map((c) => c.id)).size !== calls.length) throw new Error("one order per call");
  const need = lockOf(t);
  const noteAsset = t.buy ? t.quoteToken : t.asset;
  const usable = notes.filter((n) => !n.spent && n.kind === "Asset" && n.asset === noteAsset && n.amount >= need).sort((a, b) => (a.amount < b.amount ? -1 : 1));
  if (usable.length < calls.length) {
    throw new Error(`${calls.length} calls need ${calls.length} notes holding at least ${need} each; you have ${usable.length}. Split a note first.`);
  }
  return calls.map((c, i) => new V2Account(secret, leaves, [usable[i]!]).spotOrder({ ...t, salt: blind(t.salt, 1_000_000n + c.id), context: c.context }));
}

/**
 * The self-transfers that cut a note of `amount` into `n` notes of `need` each (plus what is left): each spends the
 * previous change into one `need` note and the rest. n − 1 transfers; the last one's change is the n-th note.
 */
export function splitSteps(amount: bigint, need: bigint, n: number) {
  if (n < 1) throw new Error("at least one order");
  if (amount < need * BigInt(n)) throw new Error(`a note of ${amount} cannot hold ${n} orders of ${need}`);
  const steps: { spend: bigint; outs: [bigint, bigint] }[] = [];
  let rest = amount;
  for (let i = 0; i < n - 1; i++) {
    steps.push({ spend: rest, outs: [need, rest - need] });
    rest -= need;
  }
  return { steps, notes: [...Array<bigint>(n - 1).fill(need), rest] };
}

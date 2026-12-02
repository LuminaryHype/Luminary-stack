// Luminary V2 typed notes in TypeScript: the same hash as circuits_v2/notes (Poseidon2 over BN254 through bb.js).
import { H } from "../protocol";

export const NOTE_KIND = { Asset: 0n, Margin: 1n, Position: 2n, Ticket: 3n, Square: 4n, Outcome: 5n } as const;
export type NoteKind = keyof typeof NOTE_KIND;

const TAG_NOTE_V2 = 9n;
const TAG_ORDER_V2 = 10n;

/** Poseidon2(TAG_NOTE_V2, kind, asset, amount, aux, owner, blinding, label). `aux` is 0 for asset and margin notes. */
export const noteV2 = (kind: bigint, asset: bigint, amount: bigint, aux: bigint, owner: bigint, blinding: bigint, label: bigint) =>
  H(TAG_NOTE_V2, kind, asset, amount, aux, owner, blinding, label);

/** A resting V2 order (circuits_v2/notes order2): Poseidon2(TAG_ORDER_V2, kind, owner, asset, buy, qty, hasLimit, limitUsd, roll, rollsLeft, lock, salt, label). */
export const orderV2 = (
  kind: bigint,
  owner: bigint,
  asset: bigint,
  buy: boolean,
  qty: bigint,
  hasLimit: boolean,
  limitUsd: bigint,
  roll: boolean,
  rollsLeft: bigint,
  lock: bigint,
  salt: bigint,
  label: bigint,
) => H(TAG_ORDER_V2, kind, owner, asset, BigInt(buy), qty, BigInt(hasLimit), limitUsd, BigInt(roll), rollsLeft, lock, salt, label);

/** Outcome notes and orders (circuits_v2/notes/src/outcome.nr). */
export const outcomeAsset = (market: bigint, side: 0 | 1) => market * 2n + BigInt(side);
export const outcomeNote = (market: bigint, side: 0 | 1, shares: bigint, owner: bigint, blinding: bigint, label: bigint) =>
  noteV2(NOTE_KIND.Outcome, market, shares, BigInt(side), owner, blinding, label);

/** Square notes and orders (circuits_v2/notes/src/square.nr). */
export const squareNote = (market: bigint, units: bigint, owner: bigint, blinding: bigint, label: bigint) => noteV2(NOTE_KIND.Square, market, units, 0n, owner, blinding, label);
export const squareOrderHash = (owner: bigint, market: bigint, mint: boolean, amount: bigint, limit: bigint, salt: bigint, label: bigint) =>
  H(16n, owner, market, BigInt(mint), amount, limit, salt, label);

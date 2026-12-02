// "Verify it yourself" for V2: every V2 call settles in shards of 64 orders, one proof each, through one of five desks.
// Each shard's public inputs are, in circuit order, a header (the call's pinned values), per-slot arrays of 64 (the
// orders and their outputs) and a trailer (the running state that chains the shards and, on the last shard, the call's
// totals). This rebuilds them exactly as each desk's _shardInputs does, from values a browser reads from the chain (the
// call's storage and the settle calldata), and verifies each shard's proof with bb.js against the published V2 circuit.
// src/shielded/v2/verify.check.ts checks the layouts against real shard proofs, word for word.
import { toBeHex, zeroPadValue } from "ethers";

export const SHARD = 64;

/** Each settling circuit's shape: header words, per-slot arrays, trailer words, and the desk that settles it. */
export const LAYOUTS = {
  auction_clear_v2: { desk: "PoolV2.settleBatch", header: 10, arrays: 4, trailer: 6 },
  spot_clear_h: { desk: "SpotDeskH.settle", header: 10, arrays: 3, trailer: 5 },
  ticket_clear_v2: { desk: "TicketDesk.settle", header: 13, arrays: 6, trailer: 5 },
  square_clear: { desk: "SquareDesk.settle", header: 5, arrays: 3, trailer: 7 },
  outcome_cross: { desk: "OutcomeDesk.settle", header: 6, arrays: 3, trailer: 11 },
} as const;
export type SettleCircuit = keyof typeof LAYOUTS;

export type Word = bigint | string | boolean;
const word = (v: Word) =>
  typeof v === "string" ? (v.length === 42 ? zeroPadValue(v, 32) : toBeHex(BigInt(v), 32)).toLowerCase() : toBeHex(typeof v === "boolean" ? (v ? 1n : 0n) : v, 32);

/** One shard's public inputs from its parts, checked against the circuit's layout. */
export function shardInputs(circuit: SettleCircuit, header: Word[], arrays: Word[][], trailer: Word[]): string[] {
  const l = LAYOUTS[circuit];
  if (header.length !== l.header || arrays.length !== l.arrays || trailer.length !== l.trailer || arrays.some((a) => a.length !== SHARD)) {
    throw new Error(`shardInputs(${circuit}): want ${l.header} + ${l.arrays}×${SHARD} + ${l.trailer} words`);
  }
  return [...header, ...arrays.flat(), ...trailer].map(word);
}

/** The commitments shard `k` proves over: its 64 slots of the call's order list, an excluded or missing slot as 0. */
export function slotsOf(list: Word[], k: number, excluded = 0n): Word[] {
  return Array.from({ length: SHARD }, (_, j) => {
    const slot = k * SHARD + j;
    return slot < list.length && ((excluded >> BigInt(slot)) & 1n) === 0n ? list[slot]! : 0n;
  });
}

/** What a settle call carries per shard. */
export interface Shard {
  fills: Word[];
  residuals: Word[]; // refunds, for Square
  extra?: Word[][]; // rolls (PoolV2 spot calls); new tags, new gens and dead closes (tickets)
  stateOut: Word;
}

/** Every shard's inputs; `trailer(last, stateIn, stateOut)` is the desk's own. Shard k opens shard k−1's state. */
function chain(circuit: SettleCircuit, header: Word[], list: Word[], shards: Shard[], excluded: bigint, trailer: (last: boolean, stateIn: Word, stateOut: Word) => Word[]) {
  let stateIn: Word = 0n;
  return shards.map((s, k) => {
    const inputs = shardInputs(circuit, header, [slotsOf(list, k, excluded), s.fills, s.residuals, ...(s.extra ?? [])], trailer(k === shards.length - 1, stateIn, s.stateOut));
    stateIn = s.stateOut;
    return inputs;
  });
}
const onLast = (last: boolean, words: Word[]) => words.map((w) => (last ? w : 0n));

/** PoolV2.settleBatch (auction_clear_v2). Header: asset, unit, quote, quote unit, ref, band, quote price, fee, p*, volume. */
export const poolCall = (header: Word[], list: Word[], shards: Shard[], c: { feeOwner: Word; feeNote: Word; roll: boolean; excluded: bigint }) =>
  chain("auction_clear_v2", header, list, shards, c.excluded, (last, sIn, sOut) => [c.feeOwner, last ? c.feeNote : 0n, c.roll, sIn, sOut, last]);

/** SpotDeskH.settle (spot_clear_h). Header: pair (4), ref, slip, net side, net, filled, average price. */
export const spotCall = (header: Word[], list: Word[], shards: Shard[], totals: [Word, Word]) =>
  chain("spot_clear_h", header, list, shards, 0n, (last, sIn, sOut) => [sIn, sOut, last, ...onLast(last, totals)]);

/** TicketDesk.settle (ticket_clear_v2). Header: market (3), ref, step, leverage, mm, funding (2), net side, net, filled, average. */
export const ticketCall = (header: Word[], list: Word[], shards: Shard[], totals: [Word, Word]) =>
  chain("ticket_clear_v2", header, list, shards, 0n, (last, sIn, sOut) => [sIn, sOut, last, ...onLast(last, totals)]);

/** SquareDesk.settle (square_clear). Header: market, quote, unit, value, fee. Totals: minted, redeemed, quote in, out. */
export const squareCall = (header: Word[], list: Word[], shards: Shard[], totals: Word[]) =>
  chain("square_clear", header, list, shards, 0n, (last, sIn, sOut) => [sIn, sOut, last, ...onLast(last, totals)]);

/** OutcomeDesk.settle (outcome_cross). Header: market, quote, unit, fee, p*, volume. Totals: the four share sums, paid, received. */
export const outcomeCall = (header: Word[], list: Word[], shards: Shard[], c: { feeOwner: Word; feeNote: Word; totals: Word[] }) =>
  chain("outcome_cross", header, list, shards, 0n, (last, sIn, sOut) => [c.feeOwner, last ? c.feeNote : 0n, sIn, sOut, last, ...onLast(last, c.totals)]);

let api: ReturnType<typeof import("@aztec/bb.js").Barretenberg.new> | undefined;

/** Verifies one shard proof with bb.js against a V2 circuit's verification key (EVM target, as the on-chain verifiers).
 * The key is the published one (circuits_v2/target/<circuit>/vk, written with the verifier by gen-verifiers.sh), about
 * 1.9 KB: deriving it in the browser from the circuit would need 2^20 setup points (64 MB) for the sharded circuits.
 * `keyInCode` (src/shielded/verify-clearing.ts) ties it to the chain: every word of it is a constant the deployed
 * verifier pushes, in order. */
export async function verifyShard(vk: Uint8Array, proof: Uint8Array, inputs: string[]) {
  const { Barretenberg, UltraHonkVerifierBackend } = await import("@aztec/bb.js");
  const verifier = new UltraHonkVerifierBackend(await (api ??= Barretenberg.new({ threads: 1 })));
  return verifier.verifyProof({ proof, publicInputs: inputs, verificationKey: vk }, { verifierTarget: "evm" });
}

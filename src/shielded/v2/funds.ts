// Proof of funds (V2, circuits_v2/funds_floor): the counterparty's side. The prover's side is V2Account.fundsFloor.
// The proof says "the notes behind these two nullifiers, in the tree at `root`, hold at least `floor` of `asset`"; the
// counterparty checks the proof with the circuit's key, that it is bound to their own session, and on chain that the root
// is the pool's and neither nullifier is spent. Off chain only: no contract. It proves funds at that root, not a
// reservation: the notes can be spent afterwards (the block's lock at acceptance is what binds).
import { H } from "../protocol";
import { verifyShard } from "./verify";

/** The context a proof is bound to: the counterparty's session key and the quote, so it cannot be shown to anyone else. */
export const fundsContext = (sessionKey: bigint, quoteId: bigint) => H(25n, sessionKey, quoteId);

/** funds_floor's public inputs, in its ABI order. */
export const fundsPublic = (w: string[]) => {
  if (w.length !== 7) throw new Error(`funds_floor has 7 public inputs, got ${w.length}`);
  const [root, kind, asset, floor, s0, s1, context] = w.map(BigInt) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint];
  return { root, kind, asset, floor, spent: [s0, s1] as const, context };
};

export interface FundsChain {
  knownRoot(root: bigint): Promise<boolean>; // PoolV2.knownRoot
  spent(nullifier: bigint): Promise<boolean>; // PoolV2.spent
}

/** Everything the counterparty checks; ok only if every line passes. */
export async function checkFunds(
  vk: Uint8Array,
  proof: Uint8Array,
  inputs: string[],
  want: { context: bigint; kind: bigint; asset: bigint; floor: bigint },
  chain: FundsChain,
) {
  const p = fundsPublic(inputs);
  const lines: [string, boolean][] = [
    ["the proof verifies against funds_floor's key", await verifyShard(vk, proof, inputs)],
    ["it is bound to this session", p.context === want.context],
    ["it covers the asset asked for", p.kind === want.kind && p.asset === want.asset],
    ["its floor reaches the amount asked for", p.floor >= want.floor],
    ["its root is the pool's", await chain.knownRoot(p.root)],
    ["neither note is spent", !(await chain.spent(p.spent[0])) && !(await chain.spent(p.spent[1]))],
  ];
  return { ok: lines.every(([, ok]) => ok), lines, floor: p.floor };
}

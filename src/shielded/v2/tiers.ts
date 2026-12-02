// LUMI staking tiers (circuits_v2/notes/src/tier.nr): tier keys, the epoch's leaves and root, a holder's path. The
// relayer posts `tierRoot` to LumiStaking each epoch; anyone rebuilds it from the contract's events (every account with a
// tier key and a tier above 0 at the epoch's first block, one leaf each, sorted by key) and compares.
import { H, pathOf, rootOf } from "../protocol";

export const tierKey = (secret: bigint) => H(22n, secret);
export const tierLeaf = (key: bigint, tier: number, epoch: bigint) => H(23n, key, BigInt(tier), epoch);
export const perkNullifier = (secret: bigint, epoch: bigint) => H(24n, secret, epoch);

export interface TierEntry {
  key: bigint;
  tier: number; // 1..4
}

/** The epoch's leaves, in the one order everybody uses: by key. */
export const tierLeaves = (entries: TierEntry[], epoch: bigint) =>
  [...entries]
    .filter((e) => e.tier > 0)
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((e) => ({ ...e, leaf: tierLeaf(e.key, e.tier, epoch) }));

export const tierRoot = (entries: TierEntry[], epoch: bigint) => rootOf(tierLeaves(entries, epoch).map((x) => x.leaf));

/** A holder's leaf index and path in the epoch's tree. */
export function tierPath(entries: TierEntry[], epoch: bigint, key: bigint) {
  const leaves = tierLeaves(entries, epoch);
  const index = leaves.findIndex((x) => x.key === key);
  if (index < 0) throw new Error("tierPath: no leaf for this key in the epoch");
  return { index, tier: leaves[index]!.tier, path: pathOf(leaves.map((x) => x.leaf), index), root: rootOf(leaves.map((x) => x.leaf)) };
}

// Statement for an accountant (V2, circuits_v2/statement_v2): "in this period I received at least `total` of `asset`
// over `count` fills", without listing the trades. The prover's side is V2Account.statement. Every settled call
// publishes its fill notes, so the period set (the fills of every call settled in the period, in order) is public: the
// accountant rebuilds its root from the chain and checks the proof against it. A floor, not a ceiling: fills left out
// cannot be detected, so the view-key grant stays the complete record.
import { H, rootOf } from "../protocol";
import { verifyShard } from "./verify";

/** The context a statement is bound to: the accountant's key and the period, so it is no use to anyone else. */
export const statementContext = (accountantKey: bigint, periodId: bigint) => H(26n, accountantKey, periodId);

/** The period set's root, from the fill commitments of every call settled in the period (empty slots dropped). */
export const periodRoot = (fills: bigint[]) => rootOf(fills.filter((f) => f !== 0n));

/** statement_v2's public inputs, in its ABI order. */
export const statementPublic = (w: string[]) => {
  if (w.length !== 5) throw new Error(`statement_v2 has 5 public inputs, got ${w.length}`);
  const [period, asset, total, count, context] = w.map(BigInt) as [bigint, bigint, bigint, bigint, bigint];
  return { period, asset, total, count: Number(count), context };
};

/** What the accountant checks; the stated total and count are theirs only if every line passes. */
export async function checkStatement(vk: Uint8Array, proof: Uint8Array, inputs: string[], want: { context: bigint; asset: bigint; period: bigint }) {
  const p = statementPublic(inputs);
  const lines: [string, boolean][] = [
    ["the proof verifies against statement_v2's key", await verifyShard(vk, proof, inputs)],
    ["it is bound to this accountant and period", p.context === want.context],
    ["it is for the asset asked for", p.asset === want.asset],
    ["its fills are the period's, as rebuilt from the chain", p.period === want.period],
  ];
  return { ok: lines.every(([, ok]) => ok), lines, total: p.total, count: p.count };
}

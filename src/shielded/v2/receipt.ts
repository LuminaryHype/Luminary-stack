// Shareable trade receipts (V2): "I bought 0.1 UETH at $248 in call 7", posted by @handle, provable by anyone and
// revealing nothing else: no account, balance, other trade or even which slot of the call was yours. A receipt is a
// statement_v2 proof whose period set is one settled call's public fill notes: it shows notes this prover owns, of one
// asset, are among that call's fills, and states their total and count. Its context binds the handle and the call, so
// the proof cannot be passed off under another name or for another call. Checking needs only the chain (the call's fills,
// p* and pair, read by the chain readers) and statement_v2's key. Receiving the pair's asset is a buy; its quote, a sell.
import { keccak256, toUtf8Bytes } from "ethers";
import { FIELD, H } from "../protocol";
import { readSpotCall } from "./chain";
import type { Built, V2Account } from "./sdk";
import { periodRoot, statementPublic } from "./statement";
import { verifyShard } from "./verify";

/** A handle as a field element: case, spaces and a leading @ do not matter. */
export const handleField = (handle: string) => BigInt(keccak256(toUtf8Bytes(handle.trim().replace(/^@/, "").toLowerCase()))) % FIELD;
/** What a receipt's proof is bound to: the handle it was made for and the call (tag 27, apart from statements' 26). */
export const receiptContext = (handle: string, callId: bigint) => H(27n, handleField(handle), callId);

export interface Receipt {
  v: 1;
  chainId: number;
  pool: string;
  callId: number;
  asset: string; // the token received
  amount: string; // base units received over `count` fills
  count: number;
  handle: string;
  proof: string; // statement_v2
  inputs: string[];
}

/** The account's fills of `asset` in a call (its public fill notes, in order), as a statement witness for `handle`. */
export function receiptWitness(acct: V2Account, o: { asset: bigint; callFills: bigint[]; callId: bigint; handle: string }): Built & { total: bigint; count: number } {
  const w = acct.statement({ asset: o.asset, period: o.callFills, context: receiptContext(o.handle, o.callId) });
  if (w.count === 0) throw new Error("none of this account's notes is a fill of that call");
  return w;
}

/** Everything a reader checks, from the chain: ok only if every line passes. */
export async function checkReceipt(r: Receipt, vk: Uint8Array, rpcUrl: string) {
  const call = await readSpotCall(rpcUrl, r.pool, r.callId);
  if (!call) throw new Error(`call ${r.callId} is not a settled call of that pool`);
  const fills = call.shards.flatMap((s) => s.fills.map((f) => BigInt(f)));
  const p = statementPublic(r.inputs);
  const asset = BigInt(r.asset);
  const [base, quote] = [BigInt(call.header[0]!), BigInt(call.header[2]!)];
  const proof = new Uint8Array(r.proof.slice(2).match(/../g)!.map((b) => parseInt(b, 16)));
  const lines: [string, boolean][] = [
    ["the proof verifies against statement_v2's key", await verifyShard(vk, proof, r.inputs)],
    [`its notes are fills of call ${r.callId}, as read from the chain`, p.period === periodRoot(fills)],
    [`it was made for @${r.handle.replace(/^@/, "")} and this call`, p.context === receiptContext(r.handle, BigInt(r.callId))],
    ["its asset and amount are the receipt's", p.asset === asset && p.total === BigInt(r.amount) && p.count === r.count],
    ["the asset is one side of the call's pair", asset === base || asset === quote],
  ];
  return { ok: lines.every(([, ok]) => ok), lines, side: asset === base ? ("bought" as const) : ("sold" as const), pStar: call.pStar, block: call.block, tx: call.tx };
}

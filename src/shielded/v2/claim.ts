// Claim links (V2): send USDC privately as a link. The sender makes a private transfer to a fresh one-off key and puts
// that key in the link's fragment (after #: browsers never send it to a server). Whoever opens the link proves the key
// and moves the note into their own private balance, or straight to any wallet address; after that the link is dead (the
// note's nullifier is spent). Until then the sender, who also holds the key, can take it back. Nothing new on chain: a
// claim, like the send, is an ordinary transact_v2. The link is a bearer secret: anyone who has it can claim.
import { AbiCoder, keccak256, ZeroAddress } from "ethers";
import { DEPTH, FIELD, blind, nullifier, ownerPub, pathOf, rootOf } from "../protocol";
import { NOTE_KIND, noteV2 } from "./notes";

export interface ClaimLink {
  v: 1;
  chainId: number;
  pool: string;
  asset: bigint;
  amount: bigint; // base units
  label: bigint; // the sender's deposit label: a transfer keeps it
  secret: bigint; // the one-off key: whoever holds it can claim
}

/** A fresh one-off key: 31 random bytes, so it is a field element. */
export const linkSecret = () => BigInt("0x" + Array.from(crypto.getRandomValues(new Uint8Array(31)), (b) => b.toString(16).padStart(2, "0")).join(""));

/** The note a link holds: owned by the link's key, its blinding derived from the key, so the link carries nothing else. */
export const linkNote = (l: ClaimLink) => noteV2(NOTE_KIND.Asset, l.asset, l.amount, 0n, ownerPub(l.secret), blind(l.secret, 1n), l.label);

const b64 = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/"));

/** The link: everything in the fragment, nothing a server could log. */
export function toLink(base: string, l: ClaimLink) {
  const body = JSON.stringify({ v: 1, c: l.chainId, p: l.pool, a: l.asset.toString(16), m: l.amount.toString(), l: l.label.toString(16), s: l.secret.toString(16) });
  return `${base.replace(/#.*$/, "")}#claim=${b64(body)}`;
}

export function fromLink(url: string): ClaimLink {
  const m = /#claim=([A-Za-z0-9_-]+)/.exec(url);
  if (!m) throw new Error("not a claim link");
  const j = JSON.parse(unb64(m[1]!)) as { v: number; c: number; p: string; a: string; m: string; l: string; s: string };
  if (j.v !== 1) throw new Error("unknown claim link version");
  const l: ClaimLink = { v: 1, chainId: j.c, pool: j.p, asset: BigInt("0x" + j.a), amount: BigInt(j.m), label: BigInt("0x" + j.l), secret: BigInt("0x" + j.s) };
  if (l.secret <= 0n || l.secret >= FIELD || l.amount <= 0n) throw new Error("a broken claim link");
  return l;
}

const abi = AbiCoder.defaultAbiCoder();
/** PoolV2's transact context: chain, pool, recipient, relayer, fee. */
export const transactContext = (chainId: number, pool: string, to: string, relayer = ZeroAddress, fee = 0n) =>
  BigInt(keccak256(abi.encode(["uint256", "address", "address", "address", "uint256"], [chainId, pool, to, relayer, fee]))) % FIELD;

/**
 * The claim: the link note (at `leaf` of the pool's `leaves`) spent with the link's key, either into one note for
 * `toOwner` (a private balance; its blinding from the link's key, so the claimer finds it) or released to `toAddress`.
 * Returns transact_v2's inputs and the pool's Transaction fields.
 */
export function claimWitness(l: ClaimLink, leaves: bigint[], leaf: number, to: { owner: bigint } | { address: string }) {
  const n = linkNote(l);
  if (leaves[leaf] !== n) throw new Error("the link's note is not at that leaf");
  const owner = ownerPub(l.secret);
  const dummyBlinding = blind(l.secret, 9n);
  const dummy = noteV2(NOTE_KIND.Asset, l.asset, 0n, 0n, owner, dummyBlinding, l.label);
  const intoBalance = "owner" in to;
  const outOwner = intoBalance ? to.owner : owner;
  const outs = [
    { owner: outOwner, amount: intoBalance ? l.amount : 0n, blinding: blind(l.secret, 2n) },
    { owner, amount: 0n, blinding: blind(l.secret, 3n) },
  ];
  const outputs = outs.map((o) => noteV2(NOTE_KIND.Asset, l.asset, o.amount, 0n, o.owner, o.blinding, l.label));
  const spent = [nullifier(l.secret, n, BigInt(leaf)), nullifier(l.secret, dummy, 0n)];
  const released = intoBalance ? 0n : l.amount;
  const toAddr = intoBalance ? ZeroAddress : to.address;
  const root = rootOf(leaves);
  const inputs = {
    secret: l.secret, label: l.label, in_amounts: [l.amount, 0n], in_blindings: [blind(l.secret, 1n), dummyBlinding], in_indexes: [BigInt(leaf), 0n],
    in_paths: [pathOf(leaves, leaf), Array<bigint>(DEPTH).fill(0n)], out_owners: outs.map((o) => o.owner), out_amounts: outs.map((o) => o.amount),
    out_blindings: outs.map((o) => o.blinding), asp_index: 0n, asp_path: Array<bigint>(DEPTH).fill(0n), root, asp_root: 0n, spent, outputs,
    kind: NOTE_KIND.Asset, asset: l.asset, released, fee: 0n, context: transactContext(l.chainId, l.pool, toAddr), public_label: 0n,
  };
  return { inputs, root, spent, outputs, released, to: toAddr, claimed: outputs[0]! };
}

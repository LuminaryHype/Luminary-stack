// Advisory LUMI votes: checks a signed vote and weighs it by the wallet's LUMI at the proposal's snapshot block.
import { Interface, JsonRpcProvider, formatUnits, getAddress, isAddress, verifyMessage } from "ethers";
import { CHAIN_ID, CONFIG, LUMI, LUMI_HOLDER_MIN } from "@/lib/luminary-config";
import { PROPOSALS, isOpen, voteMessage } from "@/lib/proposals";
import { rpc } from "./db";
import { UserError } from "./http";

const ERC20 = new Interface(["function balanceOf(address) view returns (uint256)"]);
const MAX_AGE_MS = 10 * 60_000; // a signed vote is accepted for 10 minutes after it was issued

// balances at a past block need an archive node: the operator's RPC_URL may refuse them (403), Elysium's public RPC serves them
let archive: JsonRpcProvider | undefined;
const archiveProvider = () => (archive ??= new JsonRpcProvider(process.env["ARCHIVE_RPC_URL"]?.trim() || CONFIG.rpcUrl, CHAIN_ID, { staticNetwork: true }));

export interface VoteInput {
  proposal: unknown;
  choice: unknown;
  wallet: unknown;
  issued: unknown;
  signature: unknown;
}

/** The checks that need no chain or database: proposal open, choice offered, fresh, signed by the wallet. */
export function checkVote(v: VoteInput, now = Date.now()) {
  const p = PROPOSALS.find((x) => x.id === v.proposal);
  if (!p) throw new UserError("Unknown proposal.");
  if (!isOpen(p, now)) throw new UserError("This vote is not open.");
  if (typeof v.choice !== "string" || !p.options.includes(v.choice)) throw new UserError("Pick one of the offered choices.");
  if (typeof v.wallet !== "string" || !isAddress(v.wallet)) throw new UserError("A wallet address is required.");
  const issued = typeof v.issued === "string" ? Date.parse(v.issued) : NaN;
  if (!Number.isFinite(issued) || issued > now + 60_000 || now - issued > MAX_AGE_MS) throw new UserError("The signed vote has expired. Sign it again.");
  const wallet = getAddress(v.wallet);
  // the exact text the wallet signed: the address as submitted (any case), the rest from the proposal
  const message = voteMessage({ proposal: p.id, choice: v.choice, wallet: v.wallet, issued: v.issued as string });
  let signer = "";
  try {
    signer = verifyMessage(message, String(v.signature));
  } catch {
    // falls through to the mismatch below
  }
  if (signer !== wallet) throw new UserError("The signature does not match this wallet.");
  return { proposal: p, choice: v.choice, wallet, message, signature: String(v.signature), issued: new Date(issued).toISOString() };
}

/** Records a vote weighted by the wallet's LUMI at the snapshot block; returns that weight. */
export async function castVote(v: VoteInput) {
  if (!LUMI) throw new UserError("Voting opens once the LUMI address is set.");
  const c = checkVote(v);
  const raw = await archiveProvider().call({ to: LUMI.address, data: ERC20.encodeFunctionData("balanceOf", [c.wallet]), blockTag: c.proposal.snapshotBlock });
  const weight = formatUnits(BigInt(raw), LUMI.decimals);
  if (Number(weight) < LUMI_HOLDER_MIN) throw new UserError(`This wallet held no LUMI at the snapshot (block ${c.proposal.snapshotBlock}).`);
  // only a vote issued after the wallet's current one replaces it: an older signature (say, from the public receipts) is refused
  const put = await rpc<boolean>("lum_vote_put", { p_proposal: c.proposal.id, p_wallet: c.wallet, p_choice: c.choice, p_weight: weight, p_message: c.message, p_signature: c.signature, p_issued: c.issued });
  if (!put) throw new UserError("A newer vote from this wallet is already counted. Sign again to change it.");
  return weight;
}

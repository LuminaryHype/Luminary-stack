// The lane attester service (V2 private perps, stage P4): moves value between the Elysium and HyperEVM V2 pools over
// LaneDesk. For every LaneOut on a source desk that names a destination desk, it rebuilds the lane record from the
// lane-out transaction itself, checks it hashes to the event's lane hash, signs it with the attester key and calls
// `attest` on the destination, once (the destination's status says whether it is already done). It never completes a
// lane: the owner of the exit address proves its note (DepositProofV2) and completes it, through the relayer.
// Attesting is bounded on chain by each destination desk's per-epoch cap. It signs only: an allowed asset pair (the
// source asset must map to exactly the destination asset, same decimals), a lane the source desk still records (not
// refunded), and only once the lane-out is `confirmations` blocks deep.
import { Contract, Interface, JsonRpcProvider, Wallet, getAddress } from "ethers";
import { type Lane, laneHash, signAll } from "./lane";
import { getLogsPaced, logRange } from "./hyperevm";

const LANE = new Interface([
  "event LaneOut(uint256 indexed id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit, bytes32 lane)",
  "function laneOut(tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 amount, uint256 destChain, address destDesk, address destAsset, address exit) o, bytes proof)",
  "function status(bytes32) view returns (uint8)",
  "function outs(uint256) view returns (bytes32)",
  "function attest(tuple(uint256 srcChain, address srcDesk, address srcAsset, uint256 id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit) l, bytes[] sigs)",
]);
const CHUNK = 5_000;

export interface Side {
  rpc: JsonRpcProvider;
  chainId: bigint;
  desk: string;
}

/** Asset pairs the attester signs for: "<srcChain>:<srcAsset>" -> "<destChain>:<destAsset>" (addresses checksummed). */
export type Pairs = Record<string, string>;
export const pairKey = (chain: bigint, asset: string) => `${chain}:${getAddress(asset)}`;

/** The lanes sent from `src` to `dest` in blocks [from, to], each rebuilt from its lane-out transaction. */
export async function lanesOut(
  src: Side,
  dest: Side,
  from: number,
  to: number,
  pairs?: Pairs,
): Promise<Lane[]> {
  const out: Lane[] = [];
  const chunk = logRange(src.rpc._getConnection().url, CHUNK);
  for (let a = from; a <= to; a += chunk) {
    const logs = await getLogsPaced(src.rpc, {
      address: src.desk,
      topics: [LANE.getEvent("LaneOut")!.topicHash],
      fromBlock: a,
      toBlock: Math.min(to, a + chunk - 1),
    });
    for (const log of logs) {
      const e = LANE.parseLog(log)!;
      if (
        BigInt(e.args.destChain) !== dest.chainId ||
        getAddress(e.args.destDesk) !== getAddress(dest.desk)
      )
        continue;
      // the source asset is not in the event: read it from the lane-out call (the desk's own laneOut, relayed or not)
      const tx = await src.rpc.getTransaction(log.transactionHash);
      const call =
        tx &&
        getAddress(tx.to ?? "0x0000000000000000000000000000000000000000") === getAddress(src.desk)
          ? LANE.parseTransaction({ data: tx.data })
          : null;
      if (!call || call.name !== "laneOut") continue; // a lane-out from another contract's call: not attested here
      const l: Lane = {
        srcChain: src.chainId,
        srcDesk: getAddress(src.desk),
        srcAsset: getAddress(call.args[0].asset),
        id: BigInt(e.args.id),
        destChain: dest.chainId,
        destDesk: getAddress(dest.desk),
        destAsset: getAddress(e.args.destAsset),
        kind: Number(e.args.kind),
        amount: BigInt(e.args.amount),
        exit: getAddress(e.args.exit),
      };
      if (laneHash(l) !== e.args.lane) continue; // never sign a record that is not the one the source desk recorded
      if (pairs && pairs[pairKey(l.srcChain, l.srcAsset)] !== pairKey(l.destChain, l.destAsset))
        continue; // not an allowed pair
      out.push(l);
    }
  }
  return out;
}

/** One pass: attests every lane from `src` to `dest` in [from, head] not yet attested there. Returns what it attested. */
export async function attestPass(
  src: Side,
  dest: Side,
  attester: Wallet,
  send: (to: string, data: string) => Promise<string>,
  from: number,
  pairs: Pairs,
  confirmations = 3,
) {
  // uncached (a shared provider caches getBlockNumber), and only lane-outs `confirmations` deep
  const head = Number(await src.rpc.send("eth_blockNumber", [])) - confirmations;
  const desk = new Contract(dest.desk, LANE, dest.rpc);
  const source = new Contract(src.desk, LANE, src.rpc);
  const done: { lane: Lane; tx: string }[] = [];
  for (const l of await lanesOut(src, dest, from, head, pairs)) {
    if (Number(await desk.getFunction("status")(laneHash(l))) !== 0) continue;
    if ((await source.getFunction("outs")(l.id)) !== laneHash(l)) continue; // refunded (or never this lane) at the source
    const tuple = [
      l.srcChain,
      l.srcDesk,
      l.srcAsset,
      l.id,
      l.destChain,
      l.destDesk,
      l.destAsset,
      l.kind,
      l.amount,
      l.exit,
    ];
    const tx = await send(
      dest.desk,
      LANE.encodeFunctionData("attest", [tuple, signAll([attester], laneHash(l))]),
    );
    done.push({ lane: l, tx });
  }
  return { head, done };
}

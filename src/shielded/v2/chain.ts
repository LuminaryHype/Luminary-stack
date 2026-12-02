// V2 chain readers: what Verify it yourself, Fairness watch, statements and the call replay need, read from a V2 pool on
// chain instead of test data. For a settled spot call on PoolV2: the settle transaction (decoded from its calldata), the
// call's sealed slots (its OrderResting and OrderReclaimed events up to the settlement), the values the pool pinned (read
// at the block before), and from those every shard's public inputs rebuilt exactly as the pool builds them, ready to
// verify against the circuit's key, which keyInCode ties to the deployed verifier. The other desks' readers (SpotDeskH,
// Square, outcomes, tickets) follow the same shape and are written against the testnet deployment, where they run.
import { Contract, Interface, JsonRpcProvider, hexlify, id as topicOf, toBeHex } from "ethers";
import { fairnessOf } from "./fairness";
import { periodRoot } from "./statement";
import { LAYOUTS, SHARD, type Shard, type Word, poolCall } from "./verify";

const LOG_CHUNK = 10_000;
const SHARD_T = "tuple(bytes32[64] fills, bytes32[64] residuals, bool[64] rolls, bytes32 stateOut)";
const POOL = new Interface([
  `function settleBatch(uint256 id, tuple(uint256 pStar, uint256 crossedQty, bytes32 feeNote, bool roll, uint256 excluded, ${SHARD_T}[] shards) b, bytes[] proofs, uint256 rollInto, bytes notes)`,
  "function calls(uint256) view returns (tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint64 refUsd, uint64 quoteUsd, uint16 bandBps, uint16 feeBps, uint16 live, uint16 maxOrders, bool settled, bool voided, address asset, address quote))",
  "function quotes(address) view returns (address feed, uint88 unit, uint32 maxAge)",
  "function feeOwner() view returns (bytes32)",
  "function clearVerifier() view returns (address)",
  "function registry() view returns (address)",
  "event CallSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, uint256 excluded, bytes notes)",
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder)",
  "event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled)",
]);
const REGISTRY = new Interface(["function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))"]);
const SETTLED = topicOf("CallSettled(uint256,uint256,uint256,uint256,bytes)");
const RESTING = topicOf("OrderResting(uint256,uint256,bytes32,bytes)");
const RECLAIMED = topicOf("OrderReclaimed(uint256,uint256,bytes32,bool)");

const provider = (rpc: string) => new JsonRpcProvider(rpc, undefined, { staticNetwork: true });

async function logs(rpc: JsonRpcProvider, address: string, topics: (string | null | string[])[], fromBlock: number, toBlock?: number) {
  const head = toBlock ?? (await rpc.getBlockNumber());
  const out: Awaited<ReturnType<JsonRpcProvider["getLogs"]>> = [];
  for (let from = fromBlock; from <= head; from += LOG_CHUNK) out.push(...(await rpc.getLogs({ address, topics, fromBlock: from, toBlock: Math.min(head, from + LOG_CHUNK - 1) })));
  return out;
}

export interface SettledCall {
  id: number;
  pStar: bigint;
  volume: bigint;
  excluded: bigint;
  tx: string;
  block: number;
}

/** Every spot call PoolV2 `pool` settled since `fromBlock`, in order. */
export async function settledCalls(rpcUrl: string, pool: string, fromBlock = 0, toBlock?: number): Promise<SettledCall[]> {
  const rpc = provider(rpcUrl);
  return (await logs(rpc, pool, [SETTLED], fromBlock, toBlock)).map((l) => {
    const e = POOL.parseLog(l)!;
    return { id: Number(e.args.id), pStar: e.args.pStar, volume: e.args.crossedQty, excluded: e.args.excluded, tx: l.transactionHash, block: l.blockNumber };
  });
}

export interface ChainCall extends SettledCall {
  list: Word[]; // the call's sealed slots at settlement, as the chain recorded them
  header: Word[]; // auction_clear_v2's header, from what the pool pinned and the settle data
  shards: Shard[];
  proofs: string[];
  inputs: string[][]; // every shard's public inputs, rebuilt as PoolV2._shardInputs does
  feeNote: Word;
  verifier: string; // the pool's clearVerifier
  fairness: ReturnType<typeof fairnessOf>;
}

/** Settled spot call `id` on PoolV2 `pool`, read from the chain and rebuilt shard by shard. Null if it is not settled. */
export async function readSpotCall(rpcUrl: string, pool: string, id: number, fromBlock = 0): Promise<ChainCall | null> {
  const rpc = provider(rpcUrl);
  const idTopic = toBeHex(id, 32);
  const [settled] = await logs(rpc, pool, [SETTLED, idTopic], fromBlock);
  if (!settled) return null;
  const tx = await rpc.getTransaction(settled.transactionHash);
  if (!tx || tx.to?.toLowerCase() !== pool.toLowerCase()) return null; // settled through another contract: not a direct settle
  const call = POOL.parseTransaction({ data: tx.data });
  if (call?.name !== "settleBatch" || Number(call.args.id) !== id) return null;
  const b = call.args.b;

  // the sealed slots: each resting order in its slot, a cancelled one cleared (the pool reuses freed slots)
  const list: bigint[] = [];
  const events = (await logs(rpc, pool, [[RESTING, RECLAIMED], idTopic], fromBlock, settled.blockNumber)).filter(
    (l) => l.blockNumber < settled.blockNumber || (l.blockNumber === settled.blockNumber && l.index < settled.index),
  );
  for (const l of events) {
    const e = POOL.parseLog(l)!;
    const slot = Number(e.args.slot);
    while (list.length <= slot) list.push(0n);
    if (e.name === "OrderResting") list[slot] = BigInt(e.args.commitment);
    else if (e.args.cancelled) list[slot] = 0n;
  }

  // what the pool pinned, read at the block before the settlement (the fee owner can change later)
  const at = { blockTag: settled.blockNumber - 1 };
  const p = new Contract(pool, POOL, rpc);
  const [c, feeOwner, verifier, registry] = await Promise.all([p.getFunction("calls")(id, at), p.getFunction("feeOwner")(at), p.getFunction("clearVerifier")(at), p.getFunction("registry")(at)]);
  const [m, q] = await Promise.all([new Contract(registry, REGISTRY, rpc).getFunction("market")(c.market, at), p.getFunction("quotes")(c.quote, at)]);
  const header: Word[] = [BigInt(c.asset), m.unit, BigInt(c.quote), q.unit, c.refUsd, c.bandBps, c.quoteUsd, c.feeBps, b.pStar, b.crossedQty].map((x) => BigInt(x));
  if (header.length !== LAYOUTS.auction_clear_v2.header) throw new Error("auction_clear_v2 header layout changed");
  const shards: Shard[] = b.shards.map((s: { fills: string[]; residuals: string[]; rolls: boolean[]; stateOut: string }) => ({
    fills: [...s.fills],
    residuals: [...s.residuals],
    extra: [[...s.rolls]],
    stateOut: s.stateOut,
  }));
  // fail closed: the shards must cover every slot the events show (the pool refuses anything else, so a mismatch means
  // the events were read incompletely), and a proof for each
  const want = list.length === 0 ? 1 : Math.ceil(list.length / SHARD);
  if (shards.length !== want || call.args.proofs.length !== want) throw new Error(`call ${id}: ${shards.length} shards and ${call.args.proofs.length} proofs for ${list.length} slots (need ${want})`);
  const excluded = BigInt(b.excluded);
  const inputs = poolCall(header, list, shards, { feeOwner, feeNote: b.feeNote, roll: b.roll, excluded });
  return {
    id,
    pStar: BigInt(b.pStar),
    volume: BigInt(b.crossedQty),
    excluded,
    tx: settled.transactionHash,
    block: settled.blockNumber,
    list,
    header,
    shards,
    proofs: [...call.args.proofs].map((x: string) => hexlify(x)),
    inputs,
    feeNote: b.feeNote,
    verifier,
    fairness: fairnessOf("auction_clear_v2", list, excluded),
  };
}

/** A statement's period set: the fill notes of every spot call `pool` settled between two blocks, in settlement order.
 *  Fails if any settled call cannot be read: a root missing a call's fills would check statements against the wrong set. */
export async function periodFillsFromChain(rpcUrl: string, pool: string, fromBlock: number, toBlock?: number) {
  const fills: bigint[] = [];
  const calls = await settledCalls(rpcUrl, pool, fromBlock, toBlock);
  for (const s of calls) {
    const c = await readSpotCall(rpcUrl, pool, s.id, fromBlock);
    if (!c) throw new Error(`call ${s.id} settled but could not be read: no period root without every call's fills`);
    fills.push(...c.shards.flatMap((x) => x.fills.map(BigInt)).filter((f) => f !== 0n));
  }
  return { calls: calls.length, fills, root: periodRoot(fills) };
}

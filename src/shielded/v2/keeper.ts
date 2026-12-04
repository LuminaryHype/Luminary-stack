// V2 keeper services (M12 stage 2): the jobs that keep a V2 pool moving with nobody driving it.
//  - appendQueued: tree appends (permissionless), the queue read from `Committed` events, BATCH at a time.
//  - scheduleCall / pinDue: calls scheduled ahead (scheduler role) and pinned at their call time (permissionless).
//  - settlePinned: the operator's job. Each resting order's sealed copy is opened with the operator key and must open to
//    exactly its on-chain commitment, or its slot is left out (excluded, reclaimable). The call is cleared with the
//    reference engine, every shard proven, settled in one transaction, and each order's fill and refund openings are
//    sealed back to its owner's viewing key in the settlement's notes, so owners find them from the chain alone.
// Shard proofs are injected (bb natively for auction_clear_v2's size; the small circuits use the same `prove`).
import { AbiCoder, Contract, Interface, JsonRpcProvider, keccak256 } from "ethers";
import { type ShieldedKeys, seal } from "../crypto";
import { openAny, pqKeys, sealSym } from "./pq";
import { BATCH, blind, hex, rootOf, treeUpdateInputs } from "../protocol";
import { type CallV2, type OrderV2, commitOrder, shardCall } from "./clearing";
import { getLogsPaced, logRange, rpcFor } from "./hyperevm";

const POOL = new Interface([
  "event Committed(uint256 indexed index, bytes32 commitment)",
  "event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime)",
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder)",
  "event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled)",
  "function treeSize() view returns (uint256)",
  "function root() view returns (bytes32)",
  "function advanceTree(uint256,bytes32,bytes)",
  "function schedule(uint32,uint64) returns (uint256)",
  "function pin(uint256)",
  "function callCount() view returns (uint256)",
  "function calls(uint256) view returns (tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint64 refUsd, uint64 quoteUsd, uint16 bandBps, uint16 feeBps, uint16 live, uint16 maxOrders, bool settled, bool voided, address asset, address quote))",
  "function quotes(address) view returns (address feed, uint88 unit, uint32 maxAge)",
  "function feeOwner() view returns (bytes32)",
  "function registry() view returns (address)",
  "function settleBatch(uint256,tuple(uint256 pStar, uint256 crossedQty, bytes32 feeNote, bool roll, uint256 excluded, tuple(bytes32[64] fills, bytes32[64] residuals, bool[64] rolls, bytes32 stateOut)[] shards),bytes[],uint256,bytes)",
]);
const REGISTRY = new Interface(["function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))"]);
const abi = AbiCoder.defaultAbiCoder();
const LOG_CHUNK = 50_000; // Elysium serves wide ranges (and anvil any)

export interface KeeperDeps {
  rpcUrl: string;
  pool: string;
  fromBlock?: number;
  send: (to: string, data: string) => Promise<string>;
  prove: (circuit: string, inputs: Record<string, unknown>) => Promise<Uint8Array | string>; // proof bytes (or hex)
  /** The first call that may still need a pin or a settlement (earlier ones are done); 0 = look at every call. */
  since?: number;
}

/** What an order's sealed copy holds (sealed to the operator key by the account that placed it). */
export interface SealedOrder {
  owner: string;
  salt: string;
  buy: boolean;
  qty: string;
  hasLimit: boolean;
  limitUsd: string;
  roll: boolean;
  rollsLeft: string;
  lock: string;
  label: string;
  viewPub: string; // where its results are sealed back to (classically, when the order carries no `k`)
  k?: string; // the order's result key: its fill and refund are sealed with it (post-quantum orders)
}

const rpcOf = (url: string) => rpcFor(url);
type Log = Awaited<ReturnType<JsonRpcProvider["getLogs"]>>[number];
/** Every log of a pool read so far, per RPC and pool: a long-running keeper reads only the blocks it has not seen. */
const seen = new Map<string, { next: number; logs: Log[] }>();
const MAX_PAGE = 5_000;
/** Forgets every cached log: after a failed pass, the next one re-reads the chain (a stale cache can only stall a
 * settlement, since the pool checks every slot on chain, never misdirect one). */
export const resetLogs = () => seen.clear();
export async function logsOf(rpc: JsonRpcProvider, address: string, topics: (string | string[] | null)[], fromBlock = 0) {
  const key = `${rpc._getConnection().url}|${address.toLowerCase()}`;
  const c = seen.get(key) ?? { next: fromBlock, logs: [] };
  seen.set(key, c);
  const head = await rpc.getBlockNumber();
  while (c.next <= head) {
    let to = Math.min(head, c.next + logRange(rpc._getConnection().url, LOG_CHUNK) - 1);
    let page = await getLogsPaced(rpc, { address, fromBlock: c.next, toBlock: to });
    // a provider may cut a large answer short: a page this full is read again over half the range
    while (page.length >= MAX_PAGE) {
      if (to === c.next) throw new Error(`block ${to}: a full log page in one block; refusing to read past it`);
      to = c.next + Math.floor((to - c.next) / 2);
      page = await getLogsPaced(rpc, { address, fromBlock: c.next, toBlock: to });
    }
    c.logs.push(...page);
    c.next = to + 1; // exactly past what was read: the next pass starts at the first unread block
  }
  const match = (want: string | string[] | null, got: string | undefined) => want === null || (Array.isArray(want) ? want : [want]).some((w) => w.toLowerCase() === got?.toLowerCase());
  return c.logs.filter((l) => topics.every((t, i) => match(t, l.topics[i])));
}

/** Appends everything queued on the pool; returns how many leaves it appended. */
export async function appendQueued(k: KeeperDeps) {
  const rpc = rpcOf(k.rpcUrl);
  const leaves: bigint[] = [];
  for (const l of await logsOf(rpc, k.pool, [POOL.getEvent("Committed")!.topicHash], k.fromBlock)) {
    const e = POOL.parseLog(l)!;
    leaves[Number(e.args.index)] = BigInt(e.args.commitment);
  }
  const pool = new Contract(k.pool, POOL, rpc);
  let size = Number(await pool.getFunction("treeSize")());
  const start = size;
  while (size < leaves.length) {
    const count = Math.min(BATCH, leaves.length - size);
    const t = treeUpdateInputs(leaves, size, count);
    const proof = await k.prove("tree_update", t as unknown as Record<string, unknown>);
    await k.send(k.pool, POOL.encodeFunctionData("advanceTree", [count, hex(t.new_root), proof]));
    size += count;
    if (hex(rootOf(leaves.slice(0, size))) !== String(await pool.getFunction("root")()).toLowerCase()) throw new Error("the pool's root is not the one rebuilt here");
  }
  return size - start;
}

/** Schedules a call of `market` at `callTime` (the scheduler's role); returns its id. */
export async function scheduleCall(k: KeeperDeps, market: number, callTime: number) {
  const id = Number(await new Contract(k.pool, POOL, rpcOf(k.rpcUrl)).getFunction("callCount")());
  await k.send(k.pool, POOL.encodeFunctionData("schedule", [market, callTime]));
  return id;
}

/** Pins every call whose time has come (permissionless); returns the ids pinned. */
export async function pinDue(k: KeeperDeps) {
  const rpc = rpcOf(k.rpcUrl);
  const pool = new Contract(k.pool, POOL, rpc);
  const now = (await rpc.getBlock("pending"))!.timestamp;
  const pinned: number[] = [];
  for (let id = k.since ?? 0; id < Number(await pool.getFunction("callCount")()); id++) {
    const c = await pool.getFunction("calls")(id);
    if (c.pinnedAt === 0n && !c.voided && Number(c.callTime) <= now) {
      await k.send(k.pool, POOL.encodeFunctionData("pin", [id]));
      pinned.push(id);
    }
  }
  return pinned;
}

/** Settles every pinned call: opens the sealed orders, clears, proves, settles, seals results back. Returns the ids. */
export async function settlePinned(k: KeeperDeps, operator: ShieldedKeys, proveShards: (shards: ReturnType<typeof shardCall>["shards"]) => Promise<string[]>) {
  const rpc = rpcOf(k.rpcUrl);
  const pool = new Contract(k.pool, POOL, rpc);
  const operatorPq = pqKeys(operator.viewPriv); // opens post-quantum sealed orders
  const settled: number[] = [];
  for (let id = k.since ?? 0; id < Number(await pool.getFunction("callCount")()); id++) {
    const c = await pool.getFunction("calls")(id);
    if (c.pinnedAt === 0n || c.settled || c.voided) continue;
    // the call's slots as the chain recorded them, each with its sealed copy
    const slots: { commitment: bigint; sealed: string }[] = [];
    for (const l of await logsOf(rpc, k.pool, [[POOL.getEvent("OrderResting")!.topicHash, POOL.getEvent("OrderReclaimed")!.topicHash], abi.encode(["uint256"], [id])], k.fromBlock)) {
      const e = POOL.parseLog(l)!;
      const slot = Number(e.args.slot);
      if (e.name === "OrderResting") slots[slot] = { commitment: BigInt(e.args.commitment), sealed: e.args.sealedOrder };
      else if (e.args.cancelled) slots[slot] = { commitment: 0n, sealed: "0x" };
    }
    const market = await new Contract(await pool.getFunction("registry")(), REGISTRY, rpc).getFunction("market")(c.market);
    const q = await pool.getFunction("quotes")(c.quote);
    const asset = BigInt(c.asset);
    const orders: (OrderV2 | null)[] = [];
    const views: (string | null)[] = [];
    const resultKeys: (string | null)[] = []; // a post-quantum order's key for its results
    const leaveOut: number[] = [];
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (!s || s.commitment === 0n) {
        orders.push(null);
        views.push(null);
        resultKeys.push(null);
        continue;
      }
      // the sealed order is a list of copies (the operator's, the owner's own): the one the operator key opens counts
      let o: OrderV2 | null = null;
      let view: string | null = null;
      let key32: string | null = null;
      let copies: string[] = [];
      try {
        [copies] = abi.decode(["bytes[]"], s.sealed) as unknown as [string[]];
      } catch {}
      for (const copy of copies) {
        const plain = await openAny(copy, { viewPriv: operator.viewPriv, pqSecret: operatorPq.secretKey });
        if (!plain) continue;
        try {
          const j = JSON.parse(plain) as SealedOrder;
          const x: OrderV2 = { owner: BigInt(j.owner), salt: BigInt(j.salt), buy: j.buy, qty: BigInt(j.qty), hasLimit: j.hasLimit, limitUsd: BigInt(j.limitUsd), roll: j.roll, rollsLeft: BigInt(j.rollsLeft), lock: BigInt(j.lock), label: BigInt(j.label) };
          if (commitOrder(x, asset) !== s.commitment || x.roll) continue; // must open to its commitment; no rolling yet
          [o, view, key32] = [x, j.viewPub, typeof j.k === "string" && /^0x[0-9a-fA-F]{64}$/.test(j.k) ? j.k : null];
          break;
        } catch {}
      }
      if (!o) leaveOut.push(i);
      orders.push(o);
      views.push(view);
      resultKeys.push(key32);
    }
    const call: CallV2 = {
      asset, unit: BigInt(market.unit), quoteToken: BigInt(c.quote), quoteUnit: BigInt(q.unit), refUsd: BigInt(c.refUsd), capBps: BigInt(c.bandBps), quoteUsd: BigInt(c.quoteUsd),
      feeBps: BigInt(c.feeBps), feeOwner: BigInt(await pool.getFunction("feeOwner")()), feeBlinding: blind(operator.blindKey, 7_000_000n + BigInt(id)), rollAllowed: false,
    };
    const cleared = shardCall(orders, call);
    const proofs = await proveShards(cleared.shards);
    // each order's fill and refund openings, sealed back to its owner (the openings rebuild exactly the shard's outputs)
    const notes: string[] = [];
    for (let i = 0; i < orders.length; i++) {
      const o = orders[i];
      const out = cleared.outputs[i];
      if (!o || !out || !views[i]) continue;
      for (const n of [out.fill, out.refund]) {
        if (!n || n.amount === 0n) continue;
        const opening = JSON.stringify({ k: "0", a: n.asset.toString(), m: n.amount.toString(), b: n.blinding.toString(), l: o.label.toString() });
        notes.push(resultKeys[i] ? await sealSym(resultKeys[i]!, opening) : await seal(views[i]!, opening));
      }
    }
    const batch = {
      pStar: cleared.pStar,
      crossedQty: cleared.volume,
      feeNote: hex(cleared.shards.at(-1)!.fee_note),
      roll: false,
      excluded: leaveOut.reduce((m, i) => m | (1n << BigInt(i)), 0n),
      shards: cleared.shards.map((s) => ({ fills: s.fills.map(hex), residuals: s.residuals.map(hex), rolls: s.rolls, stateOut: hex(s.state_out) })),
    };
    await k.send(k.pool, POOL.encodeFunctionData("settleBatch", [id, batch, proofs, 0, abi.encode(["bytes[]"], [notes])]));
    settled.push(id);
  }
  return settled;
}

export const sealedHashOf = (sealed: string) => keccak256(sealed);

/** One keeper pass: append what is queued, pin what is due, settle what is pinned, append the results. Run it on a timer. */
export async function tick(k: KeeperDeps, operator: ShieldedKeys, proveShards: Parameters<typeof settlePinned>[2]) {
  const appended = await appendQueued(k);
  const pinned = await pinDue(k);
  const settled = await settlePinned(k, operator, proveShards);
  if (settled.length) await appendQueued(k);
  return { appended, pinned, settled };
}

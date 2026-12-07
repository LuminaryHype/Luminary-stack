// V2 Private Outcomes keeper: the operator's jobs on OutcomeDesk (HyperEVM), each a small function over injected deps
// (signer, provers, the operator's sealing key, HyperCore's book and settlement), as ticketKeeper.ts is for perps.
//  - scheduleOutcomeCall / pinDue: calls scheduled ahead (scheduler) and pinned at their time.
//  - openSealed: every resting order's sealed copy opened with the operator key; it counts only if it opens to exactly
//    its on-chain commitment (outcome_cross needs every order's preimage: a call with one that does not open is abandoned).
//  - quoteDue: the desk's own market making, so a lone order fills. Shortly before a call that holds someone else's
//    order, the desk's own shielded account places two sealed buys like anyone's: YES at HyperCore's YES bid and NO at
//    1 − the YES ask. A lone YES buy at or over the ask crosses the desk's NO buy (one complete set a share, split on
//    HyperCore at settlement), a lone NO buy crosses the desk's YES buy, and a lone sell is bought at the bid. Both desk
//    buys never cross each other (bid < ask). The keeper settles every call, so it books the desk's fills and residuals
//    itself (quoter.notes): no memo scan.
//  - settlePinned: clearOutcomeCall, shards proven, each slot's result sealed back to its owner. A split needs the desk's
//    HyperCore USDC (the float) to cover it as of the block's start: when short, the keeper moves the gap from the desk's
//    HyperEVM buffer (toCore) and settles next pass. A merge pays sellers from the buffer: when short, toEvm first.
//  - resolveDue: once HyperCore settled an outcome, propose the YES fraction; after the 3-day veto window, move what the
//    notes are owed from HyperCore to the buffer (toEvm), then finalize.
import { AbiCoder, Contract, Interface, JsonRpcProvider, hexlify, randomBytes } from "ethers";
import { type ShieldedKeys, seal } from "../crypto";
import { blind, hex } from "../protocol";
import { type KeeperDeps, appendQueued, logsOf } from "./keeper";
import { rpcFor } from "./hyperevm";
import { openAny, pqKeys, sealPQ } from "./pq";
import { type OutcomeCall, type OutcomeOrder, clearOutcomeCall, outcomeOrder, outcomeOutputs } from "./outcomeClear";
import { type OwnedNote, V2Account } from "./sdk";

const SHARD_T = "tuple(bytes32[64] fills, bytes32[64] residuals, bytes32 stateOut)";
const CLEARING_T = "tuple(uint256 pStar, uint256 crossedQty, bytes32 feeNote, uint256[6] totals)";
const PLACEMENT_T = "tuple(bytes32 root, bytes32 nullifier, bytes32 change, bytes32 commitment, bytes32 aspRoot)";
export const OUTCOMES = new Interface([
  "event OutcomeSet(uint32 indexed market, uint32 outcome, uint64 shareWei, uint16 settleFeeBps)",
  "event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime)",
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder)",
  "event CallSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, int256 sets, uint256[6] totals, bytes notes)",
  "function schedule(uint32,uint64) returns (uint256)",
  `function placeOrder(uint256,${PLACEMENT_T},bytes,bytes)`,
  "function pin(uint256)",
  `function settle(uint256,${CLEARING_T},${SHARD_T}[],bytes[],bytes)`,
  "function abandon(uint256)",
  "function proposeResolution(uint32,uint32)",
  "function finalizeResolution(uint32)",
  "function toCore(uint256)",
  "function toEvm(uint256)",
  "function calls(uint256) view returns (tuple(uint32 market,uint64 callTime,uint64 pinnedAt,uint16 feeBps,uint16 live,bool settled,bool voided))",
  "function orderList(uint256) view returns (bytes32[])",
  "function outcomes(uint32) view returns (tuple(uint32 outcome,uint64 shareWei,uint16 settleFeeBps,uint64[2] coreToken,bool set))",
  "function resolutions(uint32) view returns (tuple(uint64 proposedAt,uint32 fraction,bool resolved,uint128[2] pay))",
  "function outstanding(uint32,uint256) view returns (uint256)",
  "function openCalls(uint32) view returns (uint256)",
  "function minAmount(uint256) view returns (uint128)",
  "function pool() view returns (address)",
  "function registry() view returns (address)",
  "function usdc() view returns (address)",
  "function scheduler(address) view returns (bool)",
  "function keeper() view returns (address)",
  "function owner() view returns (address)",
]);
/** What the keeper signs to derive the desk's own shielded account (the quoter): its key never leaves the keeper's machine. */
export const deskAccountMessage = (chainId: number, pool: string) => `Luminary V2 outcome desk account
chain ${chainId}
pool ${pool.toLowerCase()}`;
/**
 * When a market's keeper schedules its next call (unix seconds), or null when it need not yet: calls fall on the market's
 * interval boundaries, and one is kept ahead of the collecting call, so a new call is open before the current one's time
 * (no gap with nothing to order into while the keeper's other passes run). `latest`: the market's last future call not
 * yet pinned, if any. With none, the next boundary at least a minute away.
 */
export function nextCallAt(now: number, every: number, latest?: number): number | null {
  if (latest === undefined) return (Math.floor((now + 60) / every) + 1) * every;
  return latest - now > every ? null : latest + every;
}

/**
 * When a HIP-4 outcome's question settles, unix seconds, from its description ("key:value|key:value", written by whoever
 * deployed it): the one field named exactly `time`, wholly YYYYMMDD-HHMM (UTC). null when there is no such field, more
 * than one, or it does not parse: callers refuse such an outcome (fail closed), never take it as settling later.
 */
export function settleTimeOf(description: string): number | null {
  const times = description.split("|").filter((kv) => kv.startsWith("time:"));
  if (times.length !== 1) return null;
  const t = /^time:(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(times[0]!);
  if (!t) return null;
  const [y, mo, d, h, mi] = t.slice(1).map(Number) as [number, number, number, number, number];
  const at = Date.UTC(y, mo - 1, d, h, mi);
  const back = new Date(at);
  // a real date only (20261332-2599 would roll over)
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || back.getUTCHours() !== h || back.getUTCMinutes() !== mi) return null;
  return at / 1000;
}
const OTHER = new Interface([
  "function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))",
  "function quotes(address) view returns (address feed, uint88 unit, uint32 maxAge)",
  "function feeOwner() view returns (bytes32)",
  "function balanceOf(address) view returns (uint256)",
]);
const abi = AbiCoder.defaultAbiCoder();
const ONE = 1_000_000n;
const BPS = 10_000n;
const SETTLE_DEADLINE = 2 * 3600;
const RESOLVE_DELAY = 3 * 86_400;
const SPOT_BALANCE = "0x0000000000000000000000000000000000000801";
const CORE_WEI_PER_UNIT = 100n; // HyperCore USDC has 8 decimals, the quote 6

/** The operator's copy of an outcome order (the account seals it next to its own copy; decimal strings). */
export interface SealedOutcomeOrder {
  owner: string;
  salt: string;
  label: string;
  side: 0 | 1;
  buy: boolean;
  qty: string;
  hasLimit: boolean;
  limitUsd: string;
  lock: string;
  viewPub: string;
}
/** What a settlement seals back to a slot's owner: its fill, and the call's YES price (outcomeOutputs rebuilds the notes). */
export interface OutcomeResult {
  slot: string;
  q: string;
  p: string;
}

/** The desk's own shielded account, which quotes both sides. The keeper keeps `notes` and `orders` current; persist them with `save`. */
export interface DeskQuoter {
  keys: ShieldedKeys;
  notes: OwnedNote[]; // leaf −1: not found in the tree yet
  orders: { id: number; order: OutcomeOrder; booked?: boolean }[];
  qty: bigint; // shares on each side (more on a side too cheap for the minimum buy): each side spends its own margin note, so fund the account with two deposits
  leadS?: number; // quotes go in this long before a call's time
  save?: () => Promise<void>;
}

export interface OutcomeKeeperDeps {
  rpcUrl: string;
  desk: string; // OutcomeDesk: the pool and registry are read from it
  fromBlock?: number;
  /** The first call that may still need work; 0 = every call. */
  since?: number;
  send: (to: string, data: string) => Promise<string>;
  prove: KeeperDeps["prove"]; // outcome_order (the desk's quotes)
  proveShards: (shards: ReturnType<typeof clearOutcomeCall>["shards"]) => Promise<string[]>; // outcome_cross, hex
  operator: ShieldedKeys;
  /** HyperCore's YES book of a HIP-4 outcome: best bid and ask, micro-USD; null = not two-sided (the desk stays out). */
  book: (outcome: number) => Promise<{ bid: bigint; ask: bigint } | null>;
  /** What a YES share of the outcome settled to on HyperCore, micro-USD; null = not settled. */
  settled: (outcome: number) => Promise<bigint | null>;
  quoter?: DeskQuoter;
  log?: (msg: string) => void;
}

const linked = new Map<string, Promise<string[]>>();
async function ctxOf(k: OutcomeKeeperDeps) {
  const rpc: JsonRpcProvider = rpcFor(k.rpcUrl);
  const D = new Contract(k.desk, OUTCOMES, rpc);
  if (!linked.has(k.desk)) linked.set(k.desk, Promise.all(["pool", "registry", "usdc"].map((f) => D.getFunction(f)() as Promise<string>)));
  const [pool, registry, usdc] = (await linked.get(k.desk))!;
  return {
    rpc,
    D,
    pool: pool!,
    P: new Contract(pool!, OTHER, rpc),
    M: new Contract(registry!, OTHER, rpc),
    U: new Contract(usdc!, OTHER, rpc),
    now: async () => (await rpc.getBlock("latest"))!.timestamp,
  };
}
type Ctx = Awaited<ReturnType<typeof ctxOf>>;

const say = (k: OutcomeKeeperDeps, msg: string) => (k.log ?? console.warn)(msg);
/** Runs `f` for each id; a failure is logged and skips only that one. */
async function each<T>(k: OutcomeKeeperDeps, what: string, ids: number[], f: (id: number) => Promise<T | undefined>) {
  const done: T[] = [];
  for (const id of ids) {
    try {
      const r = await f(id);
      if (r !== undefined) done.push(r);
    } catch (e) {
      say(k, `${what} ${id}: ${(e as Error).message.split(/\r?\n/)[0]!.slice(0, 200)}`);
    }
  }
  return done;
}

async function callIds(k: OutcomeKeeperDeps, x: Ctx) {
  const logs = await logsOf(x.rpc, k.desk, [OUTCOMES.getEvent("CallScheduled")!.topicHash], k.fromBlock);
  return logs.map((l) => Number(OUTCOMES.parseLog(l)!.args.id)).filter((id) => id >= (k.since ?? 0));
}
const callOf = async (x: Ctx, id: number) => x.D.getFunction("calls")(id);

/** The call's public parameters as outcome_cross takes them. */
async function outcomeCall(k: OutcomeKeeperDeps, x: Ctx, id: number, c: Awaited<ReturnType<typeof callOf>>): Promise<OutcomeCall> {
  const m = await x.M.getFunction("market")(c.market);
  const q = await x.P.getFunction("quotes")(m.quote);
  return {
    market: BigInt(c.market),
    quoteToken: BigInt(m.quote),
    quoteUnit: BigInt(q.unit),
    feeBps: BigInt(c.feeBps),
    feeOwner: BigInt(await x.P.getFunction("feeOwner")()),
    feeBlinding: blind(k.operator.blindKey, 8_000_000n + BigInt(id)),
  };
}

/** The desk's HyperCore spot balance of `token` (raw wei), through the read precompile. */
async function coreBalance(x: Ctx, token: bigint) {
  const ret = await x.rpc.call({ to: SPOT_BALANCE, data: abi.encode(["address", "uint64"], [await x.D.getAddress(), token]) });
  return BigInt(abi.decode(["uint64", "uint64", "uint64"], ret)[0]);
}

export async function scheduleOutcomeCall(k: OutcomeKeeperDeps, market: number, callTime: number) {
  const x = await ctxOf(k);
  const r = await x.rpc.getTransactionReceipt(await k.send(k.desk, OUTCOMES.encodeFunctionData("schedule", [market, callTime])));
  const e = r!.logs.map((l) => OUTCOMES.parseLog(l)).find((p) => p?.name === "CallScheduled");
  return Number(e!.args.id);
}

export async function pinDue(k: OutcomeKeeperDeps) {
  const x = await ctxOf(k);
  const now = await x.now();
  return each(k, "pin", await callIds(k, x), async (id) => {
    const c = await callOf(x, id);
    if (c.pinnedAt !== 0n || c.voided || Number(c.callTime) > now) return;
    await k.send(k.desk, OUTCOMES.encodeFunctionData("pin", [id]));
    return id;
  });
}

const toOrder = (j: SealedOutcomeOrder): OutcomeOrder => ({
  owner: BigInt(j.owner),
  salt: BigInt(j.salt),
  label: BigInt(j.label),
  side: j.side === 1 ? 1 : 0,
  buy: j.buy === true,
  qty: BigInt(j.qty),
  hasLimit: j.hasLimit === true,
  limitUsd: BigInt(j.limitUsd),
  lock: BigInt(j.lock),
});
const sealedJson = (o: OutcomeOrder, viewPub: string): SealedOutcomeOrder => ({
  owner: o.owner.toString(),
  salt: o.salt.toString(),
  label: o.label.toString(),
  side: o.side,
  buy: o.buy,
  qty: o.qty.toString(),
  hasLimit: o.hasLimit,
  limitUsd: o.limitUsd.toString(),
  lock: o.lock.toString(),
  viewPub,
});
/** An order's sealed copies as OrderResting carries them: the operator's and the owner's. */
export async function sealOutcomeOrder(o: OutcomeOrder, owner: ShieldedKeys, operator: { viewPub: string; pq: string }) {
  const j = JSON.stringify(sealedJson(o, owner.viewPub));
  return abi.encode(["bytes[]"], [[await sealPQ(operator.viewPub, operator.pq, j), await sealPQ(owner.viewPub, pqKeys(owner.viewPriv).publicKey, j)]]);
}

/** Call `id`'s resting orders opened with the operator key (null = empty slot); `unopened` slots make it unsettleable. */
export async function openSealed(k: OutcomeKeeperDeps, id: number) {
  const x = await ctxOf(k);
  const c = await callOf(x, id);
  const market = BigInt(c.market);
  const list = ((await x.D.getFunction("orderList")(id)) as string[]).map(BigInt);
  const sealedOf = new Map<string, string>();
  for (const l of await logsOf(x.rpc, k.desk, [OUTCOMES.getEvent("OrderResting")!.topicHash, abi.encode(["uint256"], [id])], k.fromBlock)) {
    const e = OUTCOMES.parseLog(l)!;
    sealedOf.set(`${e.args.slot}:${BigInt(e.args.commitment)}`, e.args.sealedOrder);
  }
  const pqSecret = pqKeys(k.operator.viewPriv).secretKey;
  const orders: (OutcomeOrder | null)[] = [];
  const views: (string | null)[] = [];
  const unopened: number[] = [];
  for (let i = 0; i < list.length; i++) {
    let o: OutcomeOrder | null = null;
    let view: string | null = null;
    if (list[i] !== 0n) {
      let copies: string[] = [];
      try {
        [copies] = abi.decode(["bytes[]"], sealedOf.get(`${i}:${list[i]}`) ?? "0x") as unknown as [string[]];
      } catch {
        // not a list of copies: unopened
      }
      for (const copy of copies) {
        const plain = await openAny(copy, { viewPriv: k.operator.viewPriv, pqSecret });
        if (!plain) continue;
        try {
          const j = JSON.parse(plain) as SealedOutcomeOrder;
          const t = toOrder(j);
          if (t.qty === 0n || outcomeOrder(t, market) !== list[i]) continue; // must open to exactly its commitment
          [o, view] = [t, typeof j.viewPub === "string" ? j.viewPub : null];
          break;
        } catch {
          // not an order: next copy
        }
      }
      if (!o) unopened.push(i);
    }
    orders.push(o);
    views.push(view);
  }
  return { c, market, list, orders, views, unopened };
}

/** The pool's tree, in order (the desk's quotes spend from it). */
async function leavesOf(k: OutcomeKeeperDeps, x: Ctx) {
  const all: bigint[] = [];
  const topic = new Interface(["event Committed(uint256 indexed index, bytes32 commitment)"]).getEvent("Committed")!.topicHash;
  for (const l of await logsOf(x.rpc, x.pool, [topic], k.fromBlock)) all[Number(BigInt(l.topics[1]!))] = BigInt(l.data);
  const size = Number(await new Contract(x.pool, ["function treeSize() view returns (uint256)"], x.rpc).getFunction("treeSize")());
  return all.slice(0, size);
}

/**
 * The desk's quotes: for every call due within `leadS` that holds someone else's order and no desk quote yet, a YES buy
 * at HyperCore's YES bid and a NO buy at 1 − the YES ask, `qty` shares each (a side the desk cannot fund is skipped).
 */
export async function quoteDue(k: OutcomeKeeperDeps) {
  const qd = k.quoter;
  if (!qd) return [];
  const x = await ctxOf(k);
  const now = await x.now();
  const operator = { viewPub: k.operator.viewPub, pq: pqKeys(k.operator.viewPriv).publicKey };
  return each(k, "quote", await callIds(k, x), async (id) => {
    const c = await callOf(x, id);
    const ours = qd.orders.filter((o) => o.id === id).length;
    if (c.pinnedAt !== 0n || c.voided || Number(c.callTime) <= now || Number(c.callTime) - now > (qd.leadS ?? 120)) return;
    if (ours > 0 || Number(c.live) === 0) return; // quoted already, or nobody to fill
    const o = await x.D.getFunction("outcomes")(c.market);
    const book = await k.book(Number(o.outcome));
    if (!book || book.bid <= 0n || book.ask >= ONE || book.bid >= book.ask) return;
    const call = await outcomeCall(k, x, id, c);
    const minBuy = BigInt(await x.D.getFunction("minAmount")(0));
    const leaves = await leavesOf(k, x);
    for (const n of qd.notes) if (n.leaf < 0) n.leaf = leaves.indexOf(new V2Account(qd.keys.secret, leaves, []).commitmentOf(n));
    const placed: number[] = [];
    for (const [side, limit] of [[0, book.bid], [1, ONE - book.ask]] as const) {
      // qty shares, or as many more as the desk's minimum buy needs at this price (a cheap side would fall under it)
      const qty = qd.qty * limit >= minBuy ? qd.qty : (minBuy + limit - 1n) / limit;
      const lock = (qty * limit * (BPS + call.feeBps) + BPS - 1n) / BPS;
      if (lock < minBuy) continue;
      const acct = new V2Account(qd.keys.secret, leaves, qd.notes.filter((n) => n.leaf >= 0));
      const salt = BigInt(hexlify(randomBytes(31)));
      let w;
      try {
        w = acct.outcomeOrder({ market: call.market, side, buy: true, qty, limitUsd: limit, lock, salt, quoteToken: call.quoteToken, quoteUnit: call.quoteUnit, minAmount: [minBuy, BigInt(await x.D.getFunction("minAmount")(1))] });
      } catch (e) {
        say(k, `quote ${id}: side ${side}: ${(e as Error).message}`);
        continue;
      }
      const spent = acct.pick("Margin", call.quoteToken, lock * call.quoteUnit);
      const order: OutcomeOrder = { owner: acct.owner, salt, label: spent.label, side, buy: true, qty, hasLimit: true, limitUsd: limit, lock };
      const proof = await k.prove("outcome_order", w.inputs);
      const placement = [hex(w.inputs.root as bigint), hex(w.spent), hex(w.change), hex(w.commitment), hex(0n)];
      await k.send(k.desk, OUTCOMES.encodeFunctionData("placeOrder", [id, placement, proof, await sealOutcomeOrder(order, qd.keys, operator)]));
      spent.spent = true;
      const left = spent.amount - lock * call.quoteUnit;
      if (left > 0n) qd.notes.push({ kind: "Margin", asset: call.quoteToken, amount: left, aux: 0n, blinding: blind(salt, 4n), label: spent.label, leaf: -1 });
      qd.orders.push({ id, order });
      placed.push(side);
    }
    await qd.save?.();
    return placed.length ? { id, bid: book.bid, ask: book.ask, sides: placed } : undefined;
  });
}

/** Settles every pinned call: clear, prove, seal results, keep the float and buffer covering it, settle. */
export async function settlePinned(k: OutcomeKeeperDeps) {
  const x = await ctxOf(k);
  return each(k, "settle", await callIds(k, x), async (id) => {
    const c = await callOf(x, id);
    if (c.pinnedAt === 0n || c.settled || c.voided) return;
    const s = await openSealed(k, id);
    if (s.unopened.length) throw new Error(`slots [${s.unopened}] do not open: cannot settle, left to abandon`);
    const call = await outcomeCall(k, x, id, c);
    const r = clearOutcomeCall(s.orders, call);

    // the float covers a split as of the block's start; the buffer pays a merge's sellers
    if (r.sets > 0n) {
      const need = r.sets * ONE * CORE_WEI_PER_UNIT;
      const have = await coreBalance(x, 0n);
      if (have < need) {
        const gap = (need - have + CORE_WEI_PER_UNIT - 1n) / CORE_WEI_PER_UNIT;
        const buffer = BigInt(await x.U.getFunction("balanceOf")(k.desk));
        if (buffer < gap) throw new Error(`the float is ${have} wei, a split of ${r.sets} needs ${need}, and the buffer holds ${buffer}: fund the desk`);
        await k.send(k.desk, OUTCOMES.encodeFunctionData("toCore", [gap]));
        say(k, `settle ${id}: float topped up by ${gap}, settles next pass`);
        return;
      }
    } else if (r.sets < 0n) {
      const owed = (r.totals[5]! - r.totals[4]!) * call.quoteUnit;
      const buffer = BigInt(await x.U.getFunction("balanceOf")(k.desk));
      if (buffer < owed) {
        await k.send(k.desk, OUTCOMES.encodeFunctionData("toEvm", [owed - buffer]));
        say(k, `settle ${id}: ${owed - buffer} moved to the buffer for the sellers, settles next pass`);
        return;
      }
    }

    const notes: string[] = [];
    for (let i = 0; i < s.orders.length; i++) {
      const o = s.orders[i];
      if (!o || !s.views[i]) {
        notes.push("0x");
        continue;
      }
      const res: OutcomeResult = { slot: String(i), q: r.filled[i]!.toString(), p: r.pStar.toString() };
      const back = outcomeOutputs(o, call, BigInt(res.q), BigInt(res.p));
      if (back.fill !== r.outputs[i]!.fill || back.residual !== r.outputs[i]!.residual) throw new Error(`slot ${i}: its sealed result would not rebuild its notes`);
      notes.push(await seal(s.views[i]!, JSON.stringify(res)));
    }
    const proofs = await k.proveShards(r.shards);
    const shards = r.shards.map((sh) => ({ fills: sh.fills.map(hex), residuals: sh.residuals.map(hex), stateOut: hex(sh.state_out) }));
    const last = r.shards[r.shards.length - 1]!;
    const clearing = [r.pStar, r.volume, hex(last.fee_note), r.totals];
    await k.send(k.desk, OUTCOMES.encodeFunctionData("settle", [id, clearing, shards, proofs, abi.encode(["bytes[]"], [notes])]));
    bookDesk(k, id, s.orders, r, call);
    await k.quoter?.save?.();
    return { id, pStar: r.pStar, volume: r.volume, sets: r.sets, totals: r.totals, filled: r.filled, outputs: r.outputs };
  });
}

/** The desk's own slots of a settled call: their fills and residuals become its notes. */
function bookDesk(k: OutcomeKeeperDeps, id: number, orders: (OutcomeOrder | null)[], r: ReturnType<typeof clearOutcomeCall>, call: OutcomeCall) {
  const qd = k.quoter;
  if (!qd) return;
  for (const d of qd.orders.filter((d) => d.id === id && !d.booked)) {
    const i = orders.findIndex((o) => o && o.owner === d.order.owner && o.salt === d.order.salt);
    if (i < 0) continue;
    const o = d.order;
    const q = r.filled[i]!;
    const { value, fee } = outcomeOutputs(o, call, q, r.pStar);
    const outcome = (amount: bigint, b: bigint): OwnedNote => ({ kind: "Outcome", asset: call.market, amount, aux: BigInt(o.side), blinding: blind(o.salt, b), label: o.label, leaf: -1 });
    const margin = (amount: bigint, b: bigint): OwnedNote => ({ kind: "Margin", asset: call.quoteToken, amount: amount * call.quoteUnit, aux: 0n, blinding: blind(o.salt, b), label: o.label, leaf: -1 });
    const made = o.buy ? [outcome(q, 0n), margin(o.lock - value - fee, 1n)] : [margin(value - fee, 0n), outcome(o.lock - q, 1n)];
    qd.notes.push(...made.filter((n) => n.amount > 0n));
    d.booked = true;
  }
}

/** Abandons calls pinned more than OutcomeDesk's deadline ago and still unsettled (every order then reclaims). */
export async function abandonDue(k: OutcomeKeeperDeps) {
  const x = await ctxOf(k);
  const now = await x.now();
  return each(k, "abandon", await callIds(k, x), async (id) => {
    const c = await callOf(x, id);
    if (c.pinnedAt === 0n || c.settled || c.voided || now < Number(c.pinnedAt) + SETTLE_DEADLINE) return;
    await k.send(k.desk, OUTCOMES.encodeFunctionData("abandon", [id]));
    return id;
  });
}

/**
 * Resolution: proposes HyperCore's settle fraction for every settled outcome; after the veto window, once no call is
 * open, makes sure the buffer holds what the notes are owed (toEvm from HyperCore, where the settled shares paid out),
 * then finalizes.
 */
export async function resolveDue(k: OutcomeKeeperDeps) {
  const x = await ctxOf(k);
  const now = await x.now();
  const markets = [...new Set((await logsOf(x.rpc, k.desk, [OUTCOMES.getEvent("OutcomeSet")!.topicHash], k.fromBlock)).map((l) => Number(OUTCOMES.parseLog(l)!.args.market)))];
  return each(k, "resolve", markets, async (m) => {
    const r = await x.D.getFunction("resolutions")(m);
    if (r.resolved) return;
    const o = await x.D.getFunction("outcomes")(m);
    if (r.proposedAt === 0n) {
      const f = await k.settled(Number(o.outcome));
      if (f === null) return;
      await k.send(k.desk, OUTCOMES.encodeFunctionData("proposeResolution", [m, f]));
      return { market: m, proposed: f };
    }
    if (now < Number(r.proposedAt) + RESOLVE_DELAY || BigInt(await x.D.getFunction("openCalls")(m)) !== 0n) return;
    const keep = BPS - BigInt(o.settleFeeBps);
    const f = BigInt(r.fraction);
    const [yes, no] = await Promise.all([0, 1].map(async (i) => BigInt(await x.D.getFunction("outstanding")(m, i))));
    const liability = yes! * ((f * keep) / BPS) + no! * (((ONE - f) * keep) / BPS);
    const mk = await x.M.getFunction("market")(m);
    const owed = liability * BigInt((await x.P.getFunction("quotes")(mk.quote)).unit);
    const buffer = BigInt(await x.U.getFunction("balanceOf")(k.desk));
    if (buffer < owed) {
      await k.send(k.desk, OUTCOMES.encodeFunctionData("toEvm", [owed - buffer]));
      return { market: m, movedToEvm: owed - buffer };
    }
    await k.send(k.desk, OUTCOMES.encodeFunctionData("finalizeResolution", [m]));
    return { market: m, finalized: liability };
  });
}

/** One pass: append the pool's queue (the desk's change notes become spendable), quote, pin, settle, abandon, resolve. */
export async function tick(k: OutcomeKeeperDeps) {
  const { pool } = await ctxOf(k);
  const tree = { rpcUrl: k.rpcUrl, pool, fromBlock: k.fromBlock, send: k.send, prove: k.prove };
  await appendQueued(tree);
  const quoted = await quoteDue(k);
  const pinned = await pinDue(k);
  const settled = await settlePinned(k);
  const abandoned = await abandonDue(k);
  const resolved = await resolveDue(k);
  if (settled.length) await appendQueued(tree);
  return { quoted, pinned, settled, abandoned, resolved };
}

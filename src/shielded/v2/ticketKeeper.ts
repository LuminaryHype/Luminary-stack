// V2 perps keeper (stage P5): the operator's jobs on TicketDesk, CoreDesk and TicketBook (HyperEVM), each a small
// function over injected deps (signer, provers, the operator's sealing keys, HyperCore fills, funding rates).
//  - scheduleTicketCall / pinDue: calls of a leveraged market scheduled ahead (scheduler) and pinned at their time.
//  - openSealed: every resting order's sealed copy opened with the operator key; it counts only if it opens to exactly
//    its on-chain commitment. ticket_clear_v2 needs the preimage of EVERY resting order, so a call with one order that
//    does not open can never settle: it is never hedged and is abandoned after TicketDesk's deadline (all reclaim).
//  - hedgeNet: B − S with eligibility at the pinned reference (closes whose bucket was liquidated count nothing), sent
//    to CoreDesk through TicketDesk.hedge with a limit inside CoreDesk's slippage of the oracle now.
//  - confirmHedge: CoreDesk's keeper reads the fill (injected: Hyperliquid's API on mainnet), then confirm, or fail.
//  - settlePinned: clearTicketCall with CoreDesk's confirmed fill, every shard proven, the settlement buffer refilled
//    from CoreDesk when winners are owed more than the margin freed, settle in one transaction, and each slot's result
//    sealed back to its owner's viewing key in the settlement's notes.
//  - accrueFunding (hourly, rate injected), liquidateDue (crossed buckets that hold live tickets), abandonDue.
import { AbiCoder, Contract, Interface, JsonRpcProvider } from "ethers";
import { type ShieldedKeys, seal } from "../crypto";
import { blind, hex } from "../protocol";
import { NOTE_KIND, noteV2 } from "./notes";
import { type KeeperDeps, appendQueued, logsOf } from "./keeper";
import { openAny, pqKeys } from "./pq";
import {
  type TicketCall,
  type TicketOrder,
  clearTicketCall,
  commitTicketOrder,
  eligibility,
  ticketNote,
} from "./ticketClear";

const SHARD_T =
  "tuple(bytes32[64] fills, bytes32[64] residuals, uint256[64] newTags, uint32[64] newGens, bytes32 stateOut)";
export const TICKETS = new Interface([
  "event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime)",
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bool close, bytes sealedOrder)",
  "event CallSettled(uint256 indexed id, uint256 refPx, uint256 netAbs, uint256 filledAbs, uint256 avgPx, uint256 payouts, uint256 released, bytes notes)",
  "function schedule(uint32,uint64) returns (uint256)",
  "function pin(uint256)",
  "function hedge(uint256,int256,uint64)",
  `function settle(uint256,${SHARD_T}[],bytes[],uint256,uint256,bytes)`,
  "function abandon(uint256)",
  "function accrue(uint32,int256)",
  "function calls(uint256) view returns (tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint64 refPx, uint16 live, bool settled, bool voided, bool hedged, bool netBuy, uint128 netAbs, uint256 intent))",
  "function orderList(uint256) view returns (bytes32[])",
  "function paid(uint32) view returns (uint128[2])",
  "function lastAccrued(uint32) view returns (uint64)",
  "function pool() view returns (address)",
  "function ref() view returns (address)",
  "function book() view returns (address)",
  "function desk() view returns (address)",
  "function registry() view returns (address)",
  "function positions() view returns (address)",
]);
const BOOK = new Interface([
  "function stepOf(uint32) view returns (uint128)",
  "function mmOf(uint32) view returns (uint16)",
  "function generation(uint32,bool,uint128) view returns (uint32)",
  "function liquidate(uint32,bool,uint128)",
]);
const DESK = new Interface([
  "function intents(uint256) view returns (tuple(uint64 callId, uint32 market, uint32 perp, uint8 szDecimals, uint8 status, int64 size, uint64 limitPx, int64 startSzi, uint64 openedAt, int64 filled, uint64 avgPx))",
  "function confirm(uint256,int256,uint64)",
  "function fail(uint256)",
  "function refill(address,uint256)",
  "function confirmDelay() view returns (uint64)",
  "function slippageBps() view returns (uint16)",
]);
const OTHER = new Interface([
  "function price(uint32) view returns (uint256, bool)",
  "function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))",
  "function marketIds() view returns (uint32[])",
  "function quotes(address) view returns (address feed, uint88 unit, uint32 maxAge)",
  "function balanceOf(address) view returns (uint256)",
  "event MarginAdjusted(uint32 indexed market, bool side, uint128 oldBucket, uint128 newBucket, bool add)",
]);
const abi = AbiCoder.defaultAbiCoder();
const KIND = { Perp: 1n, Ticket: 2n } as const; // MarketRegistry.Kind
const OPEN = 1n; // CoreDesk.Status
const CONFIRMED = 2n;
const SETTLE_DEADLINE = 2 * 3600; // TicketDesk.SETTLE_DEADLINE
const MAX_RATE_PPM = 40_000n; // TicketDesk.MAX_RATE_PPM
const TWO_128 = 1n << 128n;

/** A CoreDesk intent as the contract stores it, with its id. */
export interface Intent {
  id: number;
  callId: bigint;
  market: bigint;
  perp: bigint;
  szDecimals: bigint;
  size: bigint; // micro-units, + buy / − sell
  limitPx: bigint; // micro-USD
  openedAt: bigint;
}

export interface TicketKeeperDeps {
  rpcUrl: string;
  tickets: string; // TicketDesk: the pool, CoreDesk, TicketBook, RefReader and registry are read from it
  fromBlock?: number;
  /** The first call that may still need work (earlier ones are done); 0 = every call. */
  since?: number;
  send: (to: string, data: string) => Promise<string>;
  prove: KeeperDeps["prove"]; // tree_update
  proveShards: (shards: ReturnType<typeof clearTicketCall>["shards"]) => Promise<string[]>; // ticket_clear_v2, hex
  operator: ShieldedKeys; // opens the sealed orders
  /** What HyperCore filled of an intent: signed micro-units and the average micro-USD price; null = not known yet. */
  fills: (t: Intent) => Promise<{ filled: bigint; avgPx: bigint } | null>;
  /** The market's hourly funding rate, millionths (> 0: longs pay). */
  fundingRate: (m: { id: number; coreIndex: number }) => Promise<bigint>;
  log?: (msg: string) => void;
}

/** The operator's copy of a ticket order (the account seals it next to its own copy; decimal strings). */
export interface SealedTicketOrder {
  owner: string;
  salt: string;
  label: string;
  close: boolean;
  long: boolean;
  qty: string;
  limitUsd: string;
  margin: string;
  entryPx: string;
  paid0: [string, string];
  bucket: string;
  gen: string;
  viewPub: string;
}

/** What a settlement seals back to a slot's owner: enough to rebuild its fill and residual (ticketOutputs). */
export interface TicketResult {
  slot: string;
  q: string; // filled qty, micro-units
  p: string; // the call's clearing price, micro-USD (a new ticket's entry)
  bucket: string; // a new ticket's (opens with q > 0), else "0"
  gen: string;
  payout: string; // closes: quote micro-units paid, else "0"
  paid: [string, string]; // the call's funding indexes (a new ticket's paid0)
}

/** The fill and residual commitments a slot's order and its result rebuild (0 = none), as clearTicketCall makes them. */
export function ticketOutputs(
  o: TicketOrder,
  call: { market: bigint; quoteToken: bigint; quoteUnit: bigint },
  x: TicketResult,
) {
  const q = BigInt(x.q);
  const mq = (o.margin * q) / o.qty;
  if (o.close) {
    return {
      fill: noteV2(
        NOTE_KIND.Margin,
        call.quoteToken,
        BigInt(x.payout) * call.quoteUnit,
        0n,
        o.owner,
        blind(o.salt, 0n),
        o.label,
      ), // a dead close's is 0
      residual:
        q < o.qty
          ? ticketNote(
              call.market,
              o.long,
              o.qty - q,
              o.entryPx,
              o.margin - mq,
              o.paid0,
              o.bucket,
              o.gen,
              o.owner,
              blind(o.salt, 1n),
              o.label,
            )
          : 0n,
    };
  }
  const paid: [bigint, bigint] = [BigInt(x.paid[0]), BigInt(x.paid[1])];
  return {
    fill:
      q > 0n
        ? ticketNote(
            call.market,
            o.long,
            q,
            BigInt(x.p),
            mq,
            paid,
            BigInt(x.bucket),
            BigInt(x.gen),
            o.owner,
            blind(o.salt, 0n),
            o.label,
          )
        : 0n,
    residual: noteV2(
      NOTE_KIND.Margin,
      call.quoteToken,
      (o.margin - mq) * call.quoteUnit,
      0n,
      o.owner,
      blind(o.salt, 1n),
      o.label,
    ),
  };
}

const rpcOf = (url: string) => new JsonRpcProvider(url, undefined, { staticNetwork: true });
type Ctx = Awaited<ReturnType<typeof ctxOf>>;
const linked = new Map<string, Promise<string[]>>(); // TicketDesk → the contracts it is wired to (immutable)
const LINKS = ["pool", "ref", "book", "desk", "registry", "positions"] as const;
async function ctxOf(k: TicketKeeperDeps) {
  const rpc = rpcOf(k.rpcUrl);
  const T = new Contract(k.tickets, TICKETS, rpc);
  if (!linked.has(k.tickets))
    linked.set(k.tickets, Promise.all(LINKS.map((f) => T.getFunction(f)() as Promise<string>)));
  const [pool, ref, book, desk, registry, positions] = (await linked.get(k.tickets))!;
  const a = {
    pool: pool!,
    ref: ref!,
    book: book!,
    desk: desk!,
    registry: registry!,
    positions: positions!,
  };
  return {
    ...a,
    rpc,
    T,
    B: new Contract(a.book, BOOK, rpc),
    D: new Contract(a.desk, DESK, rpc),
    R: new Contract(a.ref, OTHER, rpc),
    M: new Contract(a.registry, OTHER, rpc),
    P: new Contract(a.pool, OTHER, rpc),
    now: async () => (await rpc.getBlock("latest"))!.timestamp,
  };
}

const say = (k: TicketKeeperDeps, msg: string) => (k.log ?? console.warn)(msg);
/** Runs `f` for one call; a failure is logged and skips only that call (a busy perp must not stall the others). */
async function each<T>(
  k: TicketKeeperDeps,
  what: string,
  ids: number[],
  f: (id: number) => Promise<T | undefined>,
) {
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

/** Every call id from `since`, from the CallScheduled logs. */
async function callIds(k: TicketKeeperDeps, x: Ctx) {
  const logs = await logsOf(
    x.rpc,
    k.tickets,
    [TICKETS.getEvent("CallScheduled")!.topicHash],
    k.fromBlock,
  );
  return logs.map((l) => Number(TICKETS.parseLog(l)!.args.id)).filter((id) => id >= (k.since ?? 0));
}

const callOf = async (x: Ctx, id: number) => x.T.getFunction("calls")(id);

/** The call's public parameters as ticket_clear_v2 takes them (funding indexes as of now). */
async function ticketCall(x: Ctx, c: Awaited<ReturnType<typeof callOf>>): Promise<TicketCall> {
  const m = await x.M.getFunction("market")(c.market);
  const [q, step, mm, paid] = await Promise.all([
    x.P.getFunction("quotes")(m.quote),
    x.B.getFunction("stepOf")(c.market),
    x.B.getFunction("mmOf")(c.market),
    x.T.getFunction("paid")(c.market),
  ]);
  return {
    market: BigInt(c.market),
    quoteToken: BigInt(m.quote),
    quoteUnit: BigInt(q.unit),
    refPx: BigInt(c.refPx),
    step: BigInt(step),
    maxLevX10: BigInt(m.maxLeverageX10),
    mmBps: BigInt(mm),
    paid: [BigInt(paid[0]), BigInt(paid[1])],
  };
}

/** Schedules a call of `market` at `callTime` (scheduler); returns its id. */
export async function scheduleTicketCall(k: TicketKeeperDeps, market: number, callTime: number) {
  const x = await ctxOf(k);
  const r = await x.rpc.getTransactionReceipt(
    await k.send(k.tickets, TICKETS.encodeFunctionData("schedule", [market, callTime])),
  );
  const e = r!.logs.map((l) => TICKETS.parseLog(l)).find((p) => p?.name === "CallScheduled");
  return Number(e!.args.id);
}

/** Pins every call whose time has come (permissionless); returns the ids pinned. */
export async function pinDue(k: TicketKeeperDeps) {
  const x = await ctxOf(k);
  const now = await x.now();
  return each(k, "pin", await callIds(k, x), async (id) => {
    const c = await callOf(x, id);
    if (c.pinnedAt !== 0n || c.voided || Number(c.callTime) > now) return;
    await k.send(k.tickets, TICKETS.encodeFunctionData("pin", [id]));
    return id;
  });
}

/**
 * Opens call `id`'s resting orders with the operator key. `orders[i]` is slot i's order (null = an empty slot); `unopened`
 * lists slots whose sealed copy does not open to their commitment: such a call cannot be settled.
 */
export async function openSealed(k: TicketKeeperDeps, id: number) {
  const x = await ctxOf(k);
  const c = await callOf(x, id);
  const market = BigInt(c.market);
  const list = ((await x.T.getFunction("orderList")(id)) as string[]).map(BigInt);
  const sealedOf = new Map<string, string>(); // `${slot}:${commitment}` → its sealed order
  for (const l of await logsOf(
    x.rpc,
    k.tickets,
    [TICKETS.getEvent("OrderResting")!.topicHash, abi.encode(["uint256"], [id])],
    k.fromBlock,
  )) {
    const e = TICKETS.parseLog(l)!;
    sealedOf.set(`${e.args.slot}:${BigInt(e.args.commitment)}`, e.args.sealedOrder);
  }
  const pqSecret = pqKeys(k.operator.viewPriv).secretKey;
  const orders: (TicketOrder | null)[] = [];
  const views: (string | null)[] = [];
  const unopened: number[] = [];
  for (let i = 0; i < list.length; i++) {
    const commitment = list[i]!;
    let o: TicketOrder | null = null;
    let view: string | null = null;
    if (commitment !== 0n) {
      let copies: string[] = [];
      try {
        [copies] = abi.decode(
          ["bytes[]"],
          sealedOf.get(`${i}:${commitment}`) ?? "0x",
        ) as unknown as [string[]];
      } catch {
        // not a list of copies: the slot stays unopened
      }
      for (const copy of copies) {
        const plain = await openAny(copy, { viewPriv: k.operator.viewPriv, pqSecret });
        if (!plain) continue;
        try {
          const j = JSON.parse(plain) as SealedTicketOrder;
          const t: TicketOrder = {
            owner: BigInt(j.owner),
            salt: BigInt(j.salt),
            label: BigInt(j.label),
            close: j.close === true,
            long: j.long === true,
            qty: BigInt(j.qty),
            limitUsd: BigInt(j.limitUsd),
            margin: BigInt(j.margin),
            entryPx: BigInt(j.entryPx),
            paid0: [BigInt(j.paid0[0]), BigInt(j.paid0[1])],
            bucket: BigInt(j.bucket),
            gen: BigInt(j.gen),
          };
          if (t.qty === 0n || commitTicketOrder(t, market) !== commitment) continue; // must open to exactly its commitment
          [o, view] = [t, typeof j.viewPub === "string" ? j.viewPub : null];
          break;
        } catch {
          // not an order: try the next copy
        }
      }
      if (!o) unopened.push(i);
    }
    orders.push(o);
    views.push(view);
  }
  return { c, market, orders, views, unopened };
}

/** Closes whose bucket was liquidated since they were placed (TicketDesk marks them dead at settlement). */
const deadOf = (x: Ctx, market: bigint, orders: (TicketOrder | null)[]) =>
  Promise.all(
    orders.map(
      async (o) =>
        !!o?.close &&
        BigInt(await x.B.getFunction("generation")(market, o.long, o.bucket)) !== o.gen,
    ),
  );

/** Hedges every pinned call (scheduler): its net B − S at a limit within CoreDesk's slippage. Returns what was sent. */
export async function hedgeNet(k: TicketKeeperDeps) {
  const x = await ctxOf(k);
  return each(k, "hedge", await callIds(k, x), async (id) => {
    const c = await callOf(x, id);
    if (c.pinnedAt === 0n || c.voided || c.settled || c.hedged) return;
    const s = await openSealed(k, id);
    if (s.unopened.length)
      throw new Error(`slots [${s.unopened}] do not open: not hedged, left to abandon`);
    const call = await ticketCall(x, c);
    const e = eligibility(s.orders, call, await deadOf(x, s.market, s.orders));
    const net = e.b - e.s;
    const [px, ok] = await x.R.getFunction("price")(c.market);
    if (!ok) throw new Error("no reference price now");
    // two thirds of CoreDesk's slippage, leaving the rest for the oracle to move before the hedge lands
    const use = (BigInt(await x.D.getFunction("slippageBps")()) * 2n) / 3n;
    const limitPx =
      net >= 0n
        ? (BigInt(px) * (10_000n + use)) / 10_000n
        : (BigInt(px) * (10_000n - use) + 9_999n) / 10_000n;
    await k.send(k.tickets, TICKETS.encodeFunctionData("hedge", [id, net, limitPx]));
    return { id, net, limitPx };
  });
}

/** CoreDesk's keeper: confirms each hedged call's intent from its fill once the confirm delay has passed, or fails it. */
export async function confirmHedge(k: TicketKeeperDeps) {
  const x = await ctxOf(k);
  const [now, delay] = [await x.now(), Number(await x.D.getFunction("confirmDelay")())];
  return each(k, "confirm", await callIds(k, x), async (id) => {
    const c = await callOf(x, id);
    if (!c.hedged || c.settled || c.voided || c.intent === 0n) return;
    const n = Number(c.intent) - 1;
    const t = await x.D.getFunction("intents")(n);
    if (BigInt(t.status) !== OPEN || now < Number(t.openedAt) + delay) return;
    const f = await k.fills({
      id: n,
      callId: BigInt(t.callId),
      market: BigInt(t.market),
      perp: BigInt(t.perp),
      szDecimals: BigInt(t.szDecimals),
      size: BigInt(t.size),
      limitPx: BigInt(t.limitPx),
      openedAt: BigInt(t.openedAt),
    });
    if (!f) return;
    await k.send(
      x.desk,
      f.filled === 0n
        ? DESK.encodeFunctionData("fail", [n])
        : DESK.encodeFunctionData("confirm", [n, f.filled, f.avgPx]),
    );
    return { id, intent: n, ...f };
  });
}

/** Settles every hedged call whose intent has ended: clears, proves, refills the buffer if owed, settles, seals back. */
export async function settlePinned(k: TicketKeeperDeps) {
  const x = await ctxOf(k);
  return each(k, "settle", await callIds(k, x), async (id) => {
    const c = await callOf(x, id);
    if (!c.hedged || c.settled || c.voided) return;
    let fill = { filledAbs: 0n, avgPx: 0n };
    if (c.intent !== 0n) {
      const t = await x.D.getFunction("intents")(Number(c.intent) - 1);
      if (BigInt(t.status) === OPEN) return; // confirmHedge first
      if (BigInt(t.status) === CONFIRMED)
        fill = {
          filledAbs: BigInt(t.filled) < 0n ? -BigInt(t.filled) : BigInt(t.filled),
          avgPx: BigInt(t.avgPx),
        };
    }
    const s = await openSealed(k, id);
    if (s.unopened.length)
      throw new Error(`slots [${s.unopened}] do not open: cannot settle, left to abandon`);
    const call = await ticketCall(x, c);
    const dead = await deadOf(x, s.market, s.orders);
    // new tickets take their bucket's current generation: clear once for the buckets, read them, clear again
    const first = clearTicketCall(s.orders, call, () => fill, dead);
    const gens = new Map<bigint, bigint>();
    for (const t of first.out.map((o) => o.newTag).filter((t) => t !== 0n)) {
      const b = (t - 1n) % TWO_128;
      gens.set(t, BigInt(await x.B.getFunction("generation")(s.market, t - 1n >= TWO_128, b)));
    }
    const r = clearTicketCall(
      s.orders,
      call,
      () => fill,
      dead,
      (long, b) => gens.get(1n + b + (long ? TWO_128 : 0n)) ?? 0n,
    );
    if (r.netBuy !== c.netBuy || r.netAbs !== BigInt(c.netAbs))
      throw new Error(
        `B − S is now ${r.netBuy ? "+" : "-"}${r.netAbs}, hedged ${c.netBuy ? "+" : "-"}${c.netAbs} (a close's bucket was liquidated since): cannot settle, left to abandon`,
      );

    // each slot's result sealed to its owner, checked to rebuild exactly the shard's outputs
    const notes: string[] = [];
    for (let i = 0; i < s.orders.length; i++) {
      const o = s.orders[i];
      const out = r.out[i]!;
      if (!o || !s.views[i]) {
        notes.push("0x");
        continue;
      }
      const res: TicketResult = {
        slot: String(i),
        q: r.filled[i]!.toString(),
        p: r.p.toString(),
        bucket: out.newTag ? ((out.newTag - 1n) % TWO_128).toString() : "0",
        gen: out.newGen.toString(),
        payout: out.payout.toString(),
        paid: [call.paid[0].toString(), call.paid[1].toString()],
      };
      const back = ticketOutputs(o, call, res);
      if (back.residual !== out.residual || (!dead[i] && back.fill !== out.fill))
        throw new Error(`slot ${i}: its sealed result would not rebuild its notes`);
      notes.push(await seal(s.views[i]!, JSON.stringify(res)));
    }
    const proofs = await k.proveShards(r.shards);

    // winners owed beyond the freed margin are paid from TicketDesk's buffer: top it up from CoreDesk's HyperEVM USDC
    if (r.payouts > r.released) {
      const need = (r.payouts - r.released) * call.quoteUnit;
      const usdc = new Contract(
        "0x" + call.quoteToken.toString(16).padStart(40, "0"),
        OTHER,
        x.rpc,
      );
      const have = BigInt(await usdc.getFunction("balanceOf")(k.tickets));
      if (have < need)
        await k.send(x.desk, DESK.encodeFunctionData("refill", [k.tickets, need - have]));
    }
    const shards = r.shards.map((sh) => ({
      fills: sh.fills.map(hex),
      residuals: sh.residuals.map(hex),
      newTags: sh.new_tags.map(hex),
      newGens: sh.new_gens.map(Number),
      stateOut: hex(sh.state_out),
    }));
    await k.send(
      k.tickets,
      TICKETS.encodeFunctionData("settle", [
        id,
        shards,
        proofs,
        r.payouts,
        r.released,
        abi.encode(["bytes[]"], [notes]),
      ]),
    );
    return {
      id,
      netBuy: r.netBuy,
      netAbs: r.netAbs,
      ...fill,
      p: r.p,
      payouts: r.payouts,
      released: r.released,
      outputs: r.out,
    };
  });
}

/** Funding keeper: an hour of each leveraged market's funding, at the injected rate (clamped to HyperCore's 4% cap). */
export async function accrueFunding(k: TicketKeeperDeps) {
  const x = await ctxOf(k);
  const now = await x.now();
  const ids = ((await x.M.getFunction("marketIds")()) as bigint[]).map(Number);
  return each(k, "accrue", ids, async (id) => {
    const m = await x.M.getFunction("market")(id);
    if (
      (BigInt(m.kind) !== KIND.Perp && BigInt(m.kind) !== KIND.Ticket) ||
      !m.listed ||
      BigInt(await x.B.getFunction("stepOf")(id)) === 0n
    )
      return;
    if (now < Number(await x.T.getFunction("lastAccrued")(id)) + 3600) return;
    if (!(await x.R.getFunction("price")(id))[1]) throw new Error("no reference price now");
    let rate = await k.fundingRate({ id, coreIndex: Number(m.coreIndex) });
    rate = rate > MAX_RATE_PPM ? MAX_RATE_PPM : rate < -MAX_RATE_PPM ? -MAX_RATE_PPM : rate;
    await k.send(k.tickets, TICKETS.encodeFunctionData("accrue", [id, rate]));
    return { market: id, rate };
  });
}

/** Live (market, side, bucket, generation) tickets, from settlements' new tickets and PositionDesk's margin changes. */
const liveSeen = new Map<string, string[]>(); // log id → its entries ("market:long:bucket:gen")
async function liveBuckets(k: TicketKeeperDeps, x: Ctx) {
  const settled = await logsOf(
    x.rpc,
    k.tickets,
    [TICKETS.getEvent("CallSettled")!.topicHash],
    k.fromBlock,
  );
  const adjusted = await logsOf(
    x.rpc,
    x.positions,
    [OTHER.getEvent("MarginAdjusted")!.topicHash],
    k.fromBlock,
  );
  for (const l of [...settled, ...adjusted]) {
    const key = `${l.transactionHash}:${l.index}`;
    if (liveSeen.has(key)) continue;
    const entries: string[] = [];
    if (l.address.toLowerCase() === k.tickets.toLowerCase()) {
      const id = TICKETS.parseLog(l)!.args.id;
      const market = (await callOf(x, Number(id))).market;
      const tx = await x.rpc.getTransaction(l.transactionHash);
      let shards: { newTags: bigint[]; newGens: bigint[] }[] = [];
      try {
        shards = TICKETS.decodeFunctionData("settle", tx!.data)[1]; // sent straight to TicketDesk (as this keeper does)
      } catch {
        say(
          k,
          `call ${id}: its settlement went through another contract; its tickets are not watched for liquidation`,
        );
      }
      for (const s of shards)
        s.newTags.forEach((t, j) => {
          if (BigInt(t) !== 0n)
            entries.push(
              `${market}:${BigInt(t) - 1n >= TWO_128}:${(BigInt(t) - 1n) % TWO_128}:${s.newGens[j]}`,
            );
        });
    } else {
      const e = OTHER.parseLog(l)!;
      const gen = await x.B.getFunction("generation")(
        e.args.market,
        e.args.side,
        e.args.newBucket,
        { blockTag: l.blockNumber },
      );
      entries.push(`${e.args.market}:${e.args.side}:${e.args.newBucket}:${gen}`);
    }
    liveSeen.set(key, entries);
  }
  return new Set([...liveSeen.values()].flat());
}

/**
 * Liquidates every bucket that holds live tickets of its current generation and that the reference has reached
 * (permissionless). Markets with a call between hedge and settlement are held back: a close resting there would turn
 * dead and change the B − S that call was hedged at, and it could never settle.
 */
// ponytail: holds a whole market for the few minutes a call is hedged and unsettled; per-bucket holds if that matters
export async function liquidateDue(k: TicketKeeperDeps) {
  const x = await ctxOf(k);
  const busy = new Set<string>();
  for (const id of await callIds(k, x)) {
    const c = await callOf(x, id);
    if (c.hedged && !c.settled && !c.voided) busy.add(String(c.market));
  }
  const prices = new Map<string, [bigint, boolean, bigint]>();
  const entries = [...(await liveBuckets(k, x))].map((e) => e.split(":"));
  const done = await each(
    k,
    "liquidate",
    entries.map((_, i) => i),
    async (i) => {
      const [market, side, bucket, gen] = entries[i]!;
      if (busy.has(market!)) return;
      const long = side === "true";
      if (BigInt(await x.B.getFunction("generation")(market, long, bucket)) !== BigInt(gen!))
        return; // already liquidated
      if (!prices.has(market!)) {
        const [px, ok] = await x.R.getFunction("price")(market);
        prices.set(market!, [BigInt(px), ok, BigInt(await x.B.getFunction("stepOf")(market))]);
      }
      const [px, ok, step] = prices.get(market!)!;
      const edge = BigInt(bucket!) * step;
      if (!ok || (long ? BigInt(bucket!) === 0n || px > edge : px < edge)) return;
      await k.send(x.book, BOOK.encodeFunctionData("liquidate", [market, long, bucket]));
      return { market: Number(market), long, bucket: BigInt(bucket!) };
    },
  );
  return done;
}

/** Abandons every pinned call still unsettled past TicketDesk's deadline (permissionless): all its orders reclaim. */
export async function abandonDue(k: TicketKeeperDeps) {
  const x = await ctxOf(k);
  const now = await x.now();
  return each(k, "abandon", await callIds(k, x), async (id) => {
    const c = await callOf(x, id);
    if (c.pinnedAt === 0n || c.settled || c.voided || now < Number(c.pinnedAt) + SETTLE_DEADLINE)
      return;
    await k.send(k.tickets, TICKETS.encodeFunctionData("abandon", [id]));
    return id;
  });
}

/**
 * One pass, in this order: append, liquidate (before any hedge, so a call's dead closes are fixed when its net is
 * taken), accrue funding (before settling, so a settlement proves the indexes it lands with), pin, hedge, confirm,
 * settle, abandon, append the results.
 */
export async function tick(k: TicketKeeperDeps) {
  const { pool } = await ctxOf(k);
  const tree = { rpcUrl: k.rpcUrl, pool, fromBlock: k.fromBlock, send: k.send, prove: k.prove };
  const appended = await appendQueued(tree);
  const liquidated = await liquidateDue(k);
  const accrued = await accrueFunding(k);
  const pinned = await pinDue(k);
  const hedged = await hedgeNet(k);
  const confirmed = await confirmHedge(k);
  const settled = await settlePinned(k);
  const abandoned = await abandonDue(k);
  if (settled.length) await appendQueued(tree);
  return { appended, liquidated, accrued, pinned, hedged, confirmed, settled, abandoned };
}

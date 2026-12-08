// PERPS_LIVE=1 bun scripts/ticket-keeper.ts [rpc]: the V2 perps keeper on HyperEVM mainnet (999), unattended. Every
// 15 s one pass (src/shielded/v2/ticketKeeper.ts `tick`): append the pool's queue, liquidate crossed buckets, accrue
// funding hourly, pin due calls, hedge their net on CoreDesk, confirm the fills, settle (ticket_clear_v2 shards proven
// with bb natively in WSL), abandon calls past TicketDesk's deadline; and keep a call of every listed perps market
// collecting, on the market's call interval, with the next one already scheduled (nextCallAt). Refuses to start without PERPS_LIVE=1: it sends real transactions and
// real HyperCore orders.
//   Signer: PERPS_KEEPER_KEY (a dedicated key, never the owner's), from the env or the mainnet keys file. It must be
//   TicketDesk's scheduler and funding keeper and CoreDesk's keeper; the roles are checked at start. Settlements need
//   HyperEVM big blocks (one shard verifies in ~8.7M gas): the signer's account must use big blocks
//   (scripts/hypercore-big-blocks.ts), and then all its transactions wait for one (about a minute each).
//   Operator sealing key: the signer's signature of a dedicated message (chain 999, PoolV2H), as scripts/keeper-v2.ts;
//   its public halves are printed: the app must seal ticket orders to exactly these.
//   Fills: Hyperliquid's info API (orderStatus by the intent's cloid = intent id + 1, then userFillsByTime for that oid).
//   Funding: the current hourly rate of the market's perp (metaAndAssetCtxs), in millionths.
// Desks: the crypto desk (TicketDesk, CoreDesk on HyperCore's main dex) and, once deployed, the stock desk (StockTicketDesk,
// StockCoreDesk on the xyz dex, HIP-3), one after the other in each pass with the same signer (one nonce sequence).
// Outcomes: once HYPEREVM.OutcomeDesk is set, the same pass also runs V2 Private Outcomes (src/shielded/v2/outcomeKeeper.ts
// `tick`, the same signer, which must be the desk's scheduler and keeper): a call collecting for every listed outcome, and
// the next one scheduled, until 15 minutes before its question's settle time, the desk's quotes (HyperCore's YES book, l2Book), settlement (outcome_cross
// shards proven in WSL) and the resolution (Hyperliquid's settledOutcome). The desk's own shielded account (the quoter)
// is derived from the signer's signature; its notes are kept in ~/.luminary-v2/outcome-desk.json, which
// scripts/outcome-desk-fund.ts starts (without it the desk does not quote, and a lone order does not fill).
// Addresses come from src/shielded/v2/hyperevm.ts. Nothing secret is printed.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Contract, JsonRpcProvider, NonceManager, Wallet } from "ethers";
import { proveOutcomeShards, proveTicketShards } from "../circuits_v2/prove-shards";
import { keysFromSignature } from "../src/shielded/crypto";
import { prove } from "../src/shielded/prove";
import { ready } from "../src/shielded/protocol";
import { HYPEREVM, rpcFor } from "../src/shielded/v2/hyperevm";
import { logsOf, resetLogs } from "../src/shielded/v2/keeper";
import { pqKeys } from "../src/shielded/v2/pq";
import {
  type Intent,
  TICKETS,
  type TicketKeeperDeps,
  scheduleTicketCall,
  tick,
} from "../src/shielded/v2/ticketKeeper";
import {
  type DeskQuoter,
  OUTCOMES,
  type OutcomeKeeperDeps,
  deskAccountMessage,
  scheduleOutcomeCall,
  nextCallAt,
  settleTimeOf,
  tick as outcomeTick,
} from "../src/shielded/v2/outcomeKeeper";

if (process.env.PERPS_LIVE !== "1") {
  console.error(
    "ticket-keeper: refusing to run without PERPS_LIVE=1 (it trades on HyperCore mainnet)",
  );
  process.exit(1);
}
await ready();
const RPC = process.argv.find((a) => a.startsWith("http")) ?? HYPEREVM.rpcUrl;
const provider = rpcFor(RPC); // paced: HyperEVM's public RPC rate-limits
provider.pollingInterval = 1_000;
if (Number((await provider.getNetwork()).chainId) !== HYPEREVM.chainId)
  throw new Error("HyperEVM mainnet (999) only");

const keysFile = (() => {
  try {
    return readFileSync(
      process.env.LUMINARY_KEYS ?? join(homedir(), ".luminary-mainnet", "keys.env"),
      "utf8",
    ).split(/\r?\n/);
  } catch {
    return [];
  }
})();
const pick = (n: string) =>
  process.env[n]?.trim() ||
  keysFile
    .find((l) => l.startsWith(n + "="))
    ?.slice(n.length + 1)
    .trim();
const key = pick("PERPS_KEEPER_KEY");
if (!key) throw new Error("PERPS_KEEPER_KEY required: a dedicated keeper key, never the owner's");
const signer = new Wallet(key, provider);
const me = await signer.getAddress();
const operator = keysFromSignature(
  await signer.signMessage(`Luminary V2 operator sealing key
chain ${HYPEREVM.chainId}
pool ${HYPEREVM.PoolV2H.toLowerCase()}`),
);
const sender = new NonceManager(signer);

/** A perps desk the keeper runs: its TicketDesk, CoreDesk (the HyperCore account that hedges) and TicketBook. */
type DeskSet = { name: string; tickets: string; core: string; book: string };
const DESKS: DeskSet[] = [
  { name: "crypto", tickets: HYPEREVM.TicketDesk, core: HYPEREVM.CoreDesk, book: HYPEREVM.TicketBook },
  ...(HYPEREVM.StockTicketDesk
    ? [{ name: "stocks", tickets: HYPEREVM.StockTicketDesk, core: HYPEREVM.StockCoreDesk, book: HYPEREVM.StockTicketBook }]
    : []),
];
for (const d of DESKS) {
  const T = new Contract(
    d.tickets,
    ["function scheduler(address) view returns (bool)", "function fundingKeeper() view returns (address)", "function owner() view returns (address)"],
    provider,
  );
  const core = new Contract(d.core, ["function keeper() view returns (address)", "function owner() view returns (address)"], provider);
  const missing = [
    !(await T.getFunction("scheduler")(me)) && "TicketDesk scheduler",
    (await T.getFunction("fundingKeeper")()) !== me && "TicketDesk funding keeper",
    (await core.getFunction("keeper")()) !== me && "CoreDesk keeper",
  ].filter(Boolean);
  if (missing.length) throw new Error(`${me} is not the ${d.name} desk's: ${missing.join(", ")}: grant those roles to the keeper first`);
  if ([await T.getFunction("owner")(), await core.getFunction("owner")()].includes(me))
    throw new Error(`the keeper must not own the ${d.name} desk's TicketDesk or CoreDesk: use a dedicated key`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Hyperliquid info API's JSON
const info = async (body: object): Promise<any> => {
  const r = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`info ${r.status}`);
  return r.json();
};
/** A decimal string in millionths (sizes in micro-units, prices in micro-USD); HyperCore never sends more decimals. */
const micro = (s: string) => {
  const [w, f = ""] = s.split(".");
  if (f.length > 6) throw new Error(`more than 6 decimals: ${s}`);
  return BigInt(w! + f.padEnd(6, "0"));
};

/** What HyperCore filled of intent `t` of CoreDesk `core` (its order's cloid is id + 1); null while unknown or open. */
async function fills(core: string, t: Intent) {
  const st = await info({
    type: "orderStatus",
    user: core,
    oid: "0x" + (BigInt(t.id) + 1n).toString(16).padStart(32, "0"),
  });
  if (st.status !== "order") {
    // a CoreWriter action HyperCore rejected leaves no order at all: after 5 minutes, take it as nothing filled
    return Date.now() / 1000 > Number(t.openedAt) + 300 ? { filled: 0n, avgPx: 0n } : null;
  }
  if (st.order.status === "open") return null;
  const oid = st.order.order.oid;
  const mine = (
    (await info({
      type: "userFillsByTime",
      user: core,
      startTime: (Number(t.openedAt) - 60) * 1000,
    })) as { oid: number; px: string; sz: string }[]
  ).filter((f) => f.oid === oid);
  if (!mine.length) return st.order.status === "filled" ? null : { filled: 0n, avgPx: 0n }; // filled, but not yet listed
  const qty = mine.reduce((a, f) => a + micro(f.sz), 0n);
  const notional = mine.reduce((a, f) => a + micro(f.px) * micro(f.sz), 0n);
  const buy = t.size > 0n;
  // the average never better for the pool than it was: a buy rounds up, a sell down (both stay inside the limit)
  return { filled: buy ? qty : -qty, avgPx: buy ? (notional + qty - 1n) / qty : notional / qty };
}

const dexNames: (string | null)[] = (await info({ type: "perpDexs" })).map((d: { name: string } | null) => d?.name ?? null);
/** The perp's current hourly funding rate, in millionths (> 0: longs pay). A builder dex's perp is 10,000 · dex + index. */
async function fundingRate(m: { coreIndex: number }) {
  const dex = Math.floor(m.coreIndex / 10_000);
  const [, ctxs] = await info(dex ? { type: "metaAndAssetCtxs", dex: dexNames[dex] } : { type: "metaAndAssetCtxs" });
  const rate = Number(ctxs[m.coreIndex % 10_000]?.funding);
  if (!Number.isFinite(rate)) throw new Error(`no funding for perp ${m.coreIndex}`);
  return BigInt(Math.round(rate * 1e6));
}

const circuits: Record<string, unknown> = {};
const deps = (d: DeskSet): TicketKeeperDeps => ({
  rpcUrl: RPC,
  tickets: d.tickets,
  fromBlock: HYPEREVM.deployBlock,
  since: 0,
  send: async (to, data) => {
    const r = await (await sender.sendTransaction({ to, data })).wait(1, 300_000); // big blocks come about once a minute
    if (r?.status !== 1) throw new Error("reverted");
    return r.hash;
  },
  prove: async (circuit, inputs) => {
    const path =
      circuit === "tree_update"
        ? "circuits/target/tree_update.json"
        : `circuits_v2/target/${circuit}.json`;
    circuits[path] ??= JSON.parse(readFileSync(path, "utf8"));
    return (
      await prove(
        circuits[path] as Parameters<typeof prove>[0],
        inputs as Parameters<typeof prove>[1],
        8,
      )
    ).proof;
  },
  proveShards: proveTicketShards,
  operator,
  fills: (t) => fills(d.core, t),
  fundingRate,
  log: (m) => console.warn(`  ${new Date().toISOString()} ${d.name} ${m}`),
});
const runs = DESKS.map((d) => ({ d, k: deps(d) }));

const MARKET =
  "tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed)";
const registry = new Contract(
  HYPEREVM.MarketRegistry,
  [
    `function market(uint32) view returns (${MARKET})`,
    "function marketIds() view returns (uint32[])",
  ],
  provider,
);

const DESK_FILE = join(homedir(), ".luminary-v2", "outcome-desk.json");
const QUOTE_QTY = 20n; // shares the desk quotes on each side of a call: the most a lone order fills
const big = (_: string, v: unknown) => (typeof v === "bigint" ? `${v}n` : v);
const unbig = (_: string, v: unknown) => (typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);
const outcomes = HYPEREVM.OutcomeDesk ? await outcomeSetup() : null;

console.log(
  `ticket keeper on HyperEVM, ${DESKS.map((d) => `${d.name} TicketDesk ${d.tickets}`).join(", ")}, signer ${me}; operator view key ${operator.viewPub}, ML-KEM key ${pqKeys(operator.viewPriv).publicKey.slice(0, 18)}…`,
);
// Each desk's step and the outcomes step run on their own, each abandoned after this long: one that fails or hangs must
// not stop the others (8 Dec 2026: from 00:30 UTC the stocks step failed or hung every pass and the outcomes step after it
// never ran, so outcomes had no call open and outcome 401's settled result went unproposed, while crypto kept running).
const STEP_LIMIT_MS = 10 * 60_000;
const steps: [string, () => Promise<void>][] = [
  ...runs.map((r): [string, () => Promise<void>] => [r.d.name, () => pass(r.d, r.k)]),
  ...(outcomes ? [["outcomes", () => outcomePass(outcomes)] as [string, () => Promise<void>]] : []),
];
for (;;) {
  for (const [name, step] of steps) {
    try {
      await Promise.race([
        step(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`step took over ${STEP_LIMIT_MS / 60_000} min: abandoned`)), STEP_LIMIT_MS),
        ),
      ]);
    } catch (e) {
      console.error(
        `  ${new Date().toISOString()} ${name} pass failed:`,
        (e as Error).message.split(/\r?\n/)[0]!.slice(0, 200),
      );
      sender.reset(); // re-read the nonce
      resetLogs();
    }
  }
  await new Promise((r) => setTimeout(r, 15_000));
}

/** One pass on desk `d`: a call collecting and the next one scheduled for every listed market of its book, then the keeper's jobs. */
async function pass(d: DeskSet, k: TicketKeeperDeps) {
  const T = new Contract(d.tickets, TICKETS.fragments, provider);
  const book = new Contract(d.book, ["function stepOf(uint32) view returns (uint128)"], provider);
  const now = (await provider.getBlock("latest"))!.timestamp;
  const ahead = new Map<number, number>(); // market → its last future call not yet pinned
  let firstOpen = Infinity;
  let last = k.since! - 1;
  for (const l of await logsOf(
    provider,
    d.tickets,
    [TICKETS.getEvent("CallScheduled")!.topicHash],
    HYPEREVM.deployBlock,
  )) {
    const id = Number(TICKETS.parseLog(l)!.args.id);
    if (id < k.since!) continue;
    last = Math.max(last, id);
    const c = await T.getFunction("calls")(id);
    if (!c.settled && !c.voided) firstOpen = Math.min(firstOpen, id);
    if (c.pinnedAt === 0n && !c.voided && Number(c.callTime) > now)
      ahead.set(Number(c.market), Math.max(ahead.get(Number(c.market)) ?? 0, Number(c.callTime)));
  }
  k.since = Number.isFinite(firstOpen) ? firstOpen : last + 1; // earlier calls are finished
  for (const id of ((await registry.getFunction("marketIds")()) as bigint[]).map(Number)) {
    const m = await registry.getFunction("market")(id);
    if (
      ![1n, 2n].includes(BigInt(m.kind)) ||
      !m.listed ||
      BigInt(await book.getFunction("stepOf")(id)) === 0n
    )
      continue;
    const at = nextCallAt(now, Number(m.callInterval), ahead.get(id)); // one call kept ahead of the collecting one
    if (at === null) continue;
    console.log(
      `  ${d.name} market ${id}: scheduled call ${await scheduleTicketCall(k, id, at)} at ${new Date(at * 1000).toISOString()}`,
    );
  }
  const r = await tick(k);
  const busy = Object.entries(r).filter(([, v]) => (Array.isArray(v) ? v.length : v));
  if (busy.length)
    console.log(
      `  ${new Date().toISOString()} ${d.name} ${busy.map(([n, v]) => `${n} ${Array.isArray(v) ? v.length : v}`).join(", ")}`,
    );
}

// --- V2 Private Outcomes -------------------------------------------------------------------------------------------

async function outcomeSetup(): Promise<OutcomeKeeperDeps> {
  const D = new Contract(HYPEREVM.OutcomeDesk, OUTCOMES, provider);
  if (!(await D.getFunction("scheduler")(me)) || (await D.getFunction("keeper")()) !== me)
    throw new Error(`${me} is not the OutcomeDesk's scheduler and keeper: grant those roles first`);
  if ((await D.getFunction("owner")()) === me) throw new Error("the keeper must not own the OutcomeDesk");
  let quoter: DeskQuoter | undefined;
  if (existsSync(DESK_FILE)) {
    const saved = JSON.parse(readFileSync(DESK_FILE, "utf8"), unbig) as Pick<DeskQuoter, "notes" | "orders">;
    quoter = {
      keys: keysFromSignature(await signer.signMessage(deskAccountMessage(HYPEREVM.chainId, HYPEREVM.PoolV2H))),
      notes: saved.notes,
      orders: saved.orders,
      qty: QUOTE_QTY,
      save: async () => writeFileSync(DESK_FILE, JSON.stringify({ notes: quoter!.notes, orders: quoter!.orders }, big, 1)),
    };
  } else console.warn(`  outcomes: no ${DESK_FILE} (scripts/outcome-desk-fund.ts): the desk does not quote`);
  const base = deps(DESKS[0]!);
  return {
    rpcUrl: RPC,
    desk: HYPEREVM.OutcomeDesk,
    fromBlock: HYPEREVM.deployBlock,
    since: 0,
    send: base.send,
    prove: base.prove,
    proveShards: proveOutcomeShards,
    operator,
    // HyperCore's YES book of the outcome (coin #10 · outcome), micro-USD
    book: async (o) => {
      const l = (await info({ type: "l2Book", coin: `#${o * 10}` })).levels as { px: string }[][] | undefined;
      const [bid, ask] = [l?.[0]?.[0]?.px, l?.[1]?.[0]?.px];
      return bid && ask ? { bid: micro(bid), ask: micro(ask) } : null;
    },
    // what a YES share settled to (Hyperliquid's settledOutcome: null until it settles), micro-USD
    settled: async (o) => {
      const s = await info({ type: "settledOutcome", outcome: o });
      return s?.settleFraction === undefined ? null : micro(String(s.settleFraction));
    },
    quoter,
    log: (m) => console.warn(`  ${new Date().toISOString()} outcomes ${m}`),
  };
}

/** One pass on the OutcomeDesk: a call collecting and the next one scheduled for every listed, open outcome, then the keeper's jobs. */
async function outcomePass(k: OutcomeKeeperDeps) {
  const D = new Contract(k.desk, OUTCOMES, provider);
  const now = (await provider.getBlock("latest"))!.timestamp;
  const ahead = new Map<number, number>(); // market → its last future call not yet pinned
  let firstOpen = Infinity;
  let last = k.since! - 1;
  for (const l of await logsOf(provider, k.desk, [OUTCOMES.getEvent("CallScheduled")!.topicHash], HYPEREVM.deployBlock)) {
    const id = Number(OUTCOMES.parseLog(l)!.args.id);
    if (id < k.since!) continue;
    last = Math.max(last, id);
    const c = await D.getFunction("calls")(id);
    if (!c.settled && !c.voided) firstOpen = Math.min(firstOpen, id);
    if (c.pinnedAt === 0n && !c.voided && Number(c.callTime) > now) ahead.set(Number(c.market), Math.max(ahead.get(Number(c.market)) ?? 0, Number(c.callTime)));
  }
  k.since = Number.isFinite(firstOpen) ? firstOpen : last + 1;
  const open = new Map(
    ((await info({ type: "outcomeMeta" })).outcomes as { outcome: number; description: string }[]).map((o) => [o.outcome, o.description]),
  );
  for (const l of await logsOf(provider, k.desk, [OUTCOMES.getEvent("OutcomeSet")!.topicHash], HYPEREVM.deployBlock)) {
    const e = OUTCOMES.parseLog(l)!;
    const [id, outcome] = [Number(e.args.market), Number(e.args.outcome)];
    const m = await registry.getFunction("market")(id);
    const r = await D.getFunction("resolutions")(id);
    const description = open.get(outcome);
    if (BigInt(m.kind) !== 4n || !m.listed || r.resolved || r.proposedAt !== 0n || description === undefined) continue;
    const at = nextCallAt(now, Number(m.callInterval), ahead.get(id)); // one call kept ahead of the collecting one
    if (at === null) continue;
    // no call in the last 15 minutes before the question settles; no settle time read cleanly, no call (fail closed)
    const settles = settleTimeOf(description);
    if (settles === null || at > settles - 900) continue;
    if ((await k.settled(outcome)) !== null) continue; // HyperCore settled it already: only the resolution is left
    console.log(`  outcomes market ${id}: scheduled call ${await scheduleOutcomeCall(k, id, at)} at ${new Date(at * 1000).toISOString()}`);
  }
  const r = await outcomeTick(k);
  const busy = Object.entries(r).filter(([, v]) => v.length);
  if (busy.length) console.log(`  ${new Date().toISOString()} outcomes ${busy.map(([n, v]) => `${n} ${v.length}`).join(", ")}`);
}

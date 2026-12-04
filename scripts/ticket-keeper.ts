// PERPS_LIVE=1 bun scripts/ticket-keeper.ts [rpc]: the V2 perps keeper on HyperEVM mainnet (999), unattended. Every
// 15 s one pass (src/shielded/v2/ticketKeeper.ts `tick`): append the pool's queue, liquidate crossed buckets, accrue
// funding hourly, pin due calls, hedge their net on CoreDesk, confirm the fills, settle (ticket_clear_v2 shards proven
// with bb natively in WSL), abandon calls past TicketDesk's deadline; and keep one call of every listed perps market
// collecting, at the market's next call interval. Refuses to start without PERPS_LIVE=1: it sends real transactions and
// real HyperCore orders.
//   Signer: PERPS_KEEPER_KEY (a dedicated key, never the owner's), from the env or the mainnet keys file. It must be
//   TicketDesk's scheduler and funding keeper and CoreDesk's keeper; the roles are checked at start. Settlements need
//   HyperEVM big blocks (one shard verifies in ~8.7M gas): the signer's account must use big blocks
//   (scripts/hypercore-big-blocks.ts), and then all its transactions wait for one (about a minute each).
//   Operator sealing key: the signer's signature of a dedicated message (chain 999, PoolV2H), as scripts/keeper-v2.ts;
//   its public halves are printed: the app must seal ticket orders to exactly these.
//   Fills: Hyperliquid's info API (orderStatus by the intent's cloid = intent id + 1, then userFillsByTime for that oid).
//   Funding: the current hourly rate of the market's perp (metaAndAssetCtxs), in millionths.
// Addresses come from src/shielded/v2/hyperevm.ts. Nothing secret is printed.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Contract, JsonRpcProvider, NonceManager, Wallet } from "ethers";
import { proveTicketShards } from "../circuits_v2/prove-shards";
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

const T = new Contract(
  HYPEREVM.TicketDesk,
  [
    ...TICKETS.fragments,
    "function scheduler(address) view returns (bool)",
    "function fundingKeeper() view returns (address)",
  ],
  provider,
);
const desk = new Contract(
  HYPEREVM.CoreDesk,
  ["function keeper() view returns (address)"],
  provider,
);
const missing = [
  !(await T.getFunction("scheduler")(me)) && "TicketDesk scheduler",
  (await T.getFunction("fundingKeeper")()) !== me && "TicketDesk funding keeper",
  (await desk.getFunction("keeper")()) !== me && "CoreDesk keeper",
].filter(Boolean);
if (missing.length)
  throw new Error(`${me} is not: ${missing.join(", ")}: grant those roles to the keeper first`);
const owners = [
  await new Contract(
    HYPEREVM.TicketDesk,
    ["function owner() view returns (address)"],
    provider,
  ).getFunction("owner")(),
  await new Contract(
    HYPEREVM.CoreDesk,
    ["function owner() view returns (address)"],
    provider,
  ).getFunction("owner")(),
];
if (owners.includes(me))
  throw new Error(
    "the keeper must not be the owner of TicketDesk or CoreDesk: use a dedicated key",
  );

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

/** What HyperCore filled of CoreDesk intent `t` (its order's cloid is id + 1); null while unknown or still open. */
async function fills(t: Intent) {
  const st = await info({
    type: "orderStatus",
    user: HYPEREVM.CoreDesk,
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
      user: HYPEREVM.CoreDesk,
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

/** The perp's current hourly funding rate, in millionths (> 0: longs pay). */
async function fundingRate(m: { coreIndex: number }) {
  const [, ctxs] = await info({ type: "metaAndAssetCtxs" });
  const rate = Number(ctxs[m.coreIndex]?.funding);
  if (!Number.isFinite(rate)) throw new Error(`no funding for perp ${m.coreIndex}`);
  return BigInt(Math.round(rate * 1e6));
}

const circuits: Record<string, unknown> = {};
const k: TicketKeeperDeps = {
  rpcUrl: RPC,
  tickets: HYPEREVM.TicketDesk,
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
  fills,
  fundingRate,
  log: (m) => console.warn(`  ${new Date().toISOString()} ${m}`),
};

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
const book = new Contract(
  HYPEREVM.TicketBook,
  ["function stepOf(uint32) view returns (uint128)"],
  provider,
);

console.log(
  `ticket keeper on HyperEVM, TicketDesk ${HYPEREVM.TicketDesk}, signer ${me}; operator view key ${operator.viewPub}, ML-KEM key ${pqKeys(operator.viewPriv).publicKey.slice(0, 18)}…`,
);
const PASS_LIMIT_MS = 15 * 60_000;
for (;;) {
  try {
    await Promise.race([
      pass(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("pass took over 15 min: abandoned")), PASS_LIMIT_MS),
      ),
    ]);
  } catch (e) {
    console.error(
      `  ${new Date().toISOString()} pass failed:`,
      (e as Error).message.split(/\r?\n/)[0]!.slice(0, 200),
    );
    sender.reset(); // re-read the nonce
    resetLogs();
  }
  await new Promise((r) => setTimeout(r, 15_000));
}

/** One pass: a collecting call for every listed perps market that lacks one, then the keeper's jobs. */
async function pass() {
  const now = (await provider.getBlock("latest"))!.timestamp;
  const collecting = new Set<number>();
  let firstOpen = Infinity;
  let last = k.since! - 1;
  for (const l of await logsOf(
    provider,
    HYPEREVM.TicketDesk,
    [TICKETS.getEvent("CallScheduled")!.topicHash],
    HYPEREVM.deployBlock,
  )) {
    const id = Number(TICKETS.parseLog(l)!.args.id);
    if (id < k.since!) continue;
    last = Math.max(last, id);
    const c = await T.getFunction("calls")(id);
    if (!c.settled && !c.voided) firstOpen = Math.min(firstOpen, id);
    if (c.pinnedAt === 0n && !c.voided && Number(c.callTime) > now)
      collecting.add(Number(c.market));
  }
  k.since = Number.isFinite(firstOpen) ? firstOpen : last + 1; // earlier calls are finished
  for (const id of ((await registry.getFunction("marketIds")()) as bigint[]).map(Number)) {
    const m = await registry.getFunction("market")(id);
    if (
      collecting.has(id) ||
      ![1n, 2n].includes(BigInt(m.kind)) ||
      !m.listed ||
      BigInt(await book.getFunction("stepOf")(id)) === 0n
    )
      continue;
    const every = Number(m.callInterval);
    const at = (Math.floor((now + 60) / every) + 1) * every; // the next interval boundary at least a minute away
    console.log(
      `  market ${id}: scheduled call ${await scheduleTicketCall(k, id, at)} at ${new Date(at * 1000).toISOString()}`,
    );
  }
  const r = await tick(k);
  const busy = Object.entries(r).filter(([, v]) => (Array.isArray(v) ? v.length : v));
  if (busy.length)
    console.log(
      `  ${new Date().toISOString()} ${busy.map(([n, v]) => `${n} ${Array.isArray(v) ? v.length : v}`).join(", ")}`,
    );
}

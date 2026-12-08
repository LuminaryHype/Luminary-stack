// V2 private perps (stage P6): BTC and ETH margin perps on HyperEVM, hedged on HyperCore. Not live: on the site this page
// says so unless VITE_PERPS_LIVE is "true"; on the dev server it runs against the local chain (contracts/deployments/
// 31337-v2.json, anvil's dev wallets). An account unlocks with one signature (V1's), keeps its perps balance as margin
// notes on the HyperEVM pool, deposits and withdraws margin on Elysium and moves it both ways over the lane (Elysium <->
// HyperEVM; a move still on the lane is kept in this browser to finish later), opens sealed long or short
// orders into the next call (a limit price optional; kept until filled, and stops and take-profits on positions, are
// watched by this page while it is open), and sees its positions (each rebuilt from what the keeper sealed back and found in the
// pool, never trusted). On HyperEVM every transaction after the deposit goes through Luminary's relayer (a V2 proof
// needs a big block); deposits stay with the wallet, on Elysium.
import {
  Activity,
  ArrowDownToLine,
  ArrowUpFromLine,
  History,
  Loader2,
  LockKeyhole,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import { Contract, HDNodeWallet, Interface, JsonRpcProvider, Mnemonic, getAddress, parseUnits } from "ethers";
import { Fragment, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { HedgeDesk } from "@/components/v2-hedge";
import { proveIn } from "@/components/v2-app";
import { CHAIN_HEX, CONFIG } from "@/lib/luminary-config";
import { KEY_MESSAGE, keysFromSignature } from "@/shielded/crypto";
import { ready } from "@/shielded/protocol";
import { type PerpOrder, type Position, V2LiveAccount } from "@/shielded/v2/account";
import { HYPEREVM, getLogsPaced, rpcFor } from "@/shielded/v2/hyperevm";
import { type Lane, laneHash } from "@/shielded/v2/lane";
import { NOTE_KIND } from "@/shielded/v2/notes";
import {
  CALL_TOPICS,
  type Exit,
  type PastCall,
  clock,
  exitHit,
  exitProblem,
  keeperState,
  nextCallAt,
  pastCalls,
  positionKey,
  takeBack,
} from "@/shielded/v2/perpsCalls";
import { fundingHistory, liqBucket, liqDistance, liqLevel, pnlAt } from "@/shielded/v2/tickets";

const LIVE = import.meta.env.VITE_PERPS_LIVE?.trim() === "true";
const MARGIN = NOTE_KIND.Margin;
const ANVIL = "test test test test test test test test test test test junk";
const deployments = import.meta.glob("../../contracts/deployments/*-v2{,-operator}.json", {
  eager: true,
  import: "default",
}) as Record<string, Record<string, string> | undefined>;
const local = deployments["../../contracts/deployments/31337-v2.json"];
const localOp = deployments["../../contracts/deployments/31337-v2-operator.json"];
const elysium = deployments["../../contracts/deployments/99901-v2.json"];

/** Which desk this page runs: the crypto desk (BTC, ETH on HyperCore's main dex), or with ?m=stocks the stock desk
 * (xyz:NVDA, xyz:TSLA on HyperCore's xyz dex, HIP-3: DeployV2Stocks.s.sol). Both share the pool and the notes; each
 * shows its own markets, calls and positions. Switching reloads the page. */
const STOCKS = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("m") === "stocks";
const STOCKS_LIVE = Boolean((import.meta.env.DEV && local?.StockTicketDesk) || HYPEREVM.StockTicketDesk);
/** Where the perps run: the local chain on the dev server, HyperEVM mainnet otherwise. */
const NET0 =
  import.meta.env.DEV && local
    ? {
        local: true,
        chainId: 31337,
        rpc: "http://127.0.0.1:8545",
        pool: local.PoolV2H!,
        desk: local.TicketDesk!,
        registry: local.MarketRegistry!,
        book: local.TicketBook!,
        ref: local.RefReader!,
        usdc: local.usdc!,
        usdcE: local.usdc!,
        laneH: local.LaneDeskH!,
        poolE: local.PoolV2E!,
        laneE: local.LaneDeskE!,
        rpcE: "http://127.0.0.1:8545",
        chainE: 31337,
        operator: localOp?.["viewPub"] ?? "",
        operatorPq: localOp?.["pqPub"],
        operatorE: localOp?.["viewPub"] ?? "",
        operatorPqE: localOp?.["pqPub"],
        fromBlock: 0,
      }
    : {
        local: false,
        chainId: HYPEREVM.chainId,
        rpc: HYPEREVM.rpcUrl,
        pool: HYPEREVM.PoolV2H,
        desk: HYPEREVM.TicketDesk,
        registry: HYPEREVM.MarketRegistry,
        book: HYPEREVM.TicketBook,
        ref: HYPEREVM.RefReader,
        usdc: HYPEREVM.usdc,
        usdcE: elysium?.["usdc"] ?? "", // Elysium's USDC: another address than HyperEVM's
        laneH: HYPEREVM.LaneDeskH,
        poolE: elysium?.["PoolV2"] ?? "",
        laneE: elysium?.["LaneDeskE"] ?? "",
        rpcE: "https://rpc.elysium.kinetiq.xyz",
        chainE: 99901,
        operator: HYPEREVM.operatorViewPub, // perps orders: the perps keeper's keys, chain 999
        operatorPq: HYPEREVM.operatorPqPub as string | undefined,
        operatorE: elysium?.["operatorViewPub"] ?? "", // the Elysium side: the spot operator's keys
        operatorPqE: elysium?.["operatorPqPub"],
        fromBlock: HYPEREVM.deployBlock,
      };
const NET = STOCKS
  ? {
      ...NET0,
      desk: NET0.local ? local!.StockTicketDesk! : HYPEREVM.StockTicketDesk,
      book: NET0.local ? local!.StockTicketBook! : HYPEREVM.StockTicketBook,
    }
  : NET0;
/** HyperCore's mids of the dex this desk hedges on (the stock desk's names are "xyz:NVDA"). */
const midsBody = STOCKS ? { type: "allMids", dex: "xyz" } : { type: "allMids" };

const REGISTRY = new Interface([
  "function marketIds() view returns (uint32[])",
  "function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))",
]);
const DESK = new Interface([
  "event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime)",
  "function calls(uint256) view returns (tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint64 refPx, uint16 live, bool settled, bool voided, bool hedged, bool netBuy, uint128 netAbs, uint256 intent))",
  "function paid(uint32) view returns (uint128[2])",
]);
const REF = new Interface(["function price(uint32) view returns (uint256 px, bool ok)"]);
const LANE = new Interface([
  "event LaneOut(uint256 indexed id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit, bytes32 lane)",
  "function status(bytes32) view returns (uint8)",
]);
const TRANSACT = new Interface([
  "function transact(tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 released, uint256 fee, address to, address relayer),bytes,bytes)",
]).getFunction("transact")!.selector;
/** The two ends of the lane: margin moves between Elysium's pool and HyperEVM's (the perps). */
const SIDE = {
  E: { name: "Elysium", chainId: NET.chainE, rpc: NET.rpcE, lane: NET.laneE, usdc: NET.usdcE },
  H: { name: "perps", chainId: NET.chainId, rpc: NET.rpc, lane: NET.laneH, usdc: NET.usdc },
};
/** A lane sent but not yet completed (kept in this browser, so a move can be finished later): where to, the exit index. */
type Pending = { to: "E" | "H"; j: number; lane: Lane };
const PENDING = "luminary.perps.lane";
const savePending = (p: Pending | null) =>
  p
    ? localStorage.setItem(PENDING, JSON.stringify(p, (_, v) => (typeof v === "bigint" ? v.toString() : v)))
    : localStorage.removeItem(PENDING);
const loadPending = (): Pending | null => {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING) ?? "null") as Pending | null;
    if (!p) return null;
    const l = p.lane;
    return { ...p, lane: { ...l, srcChain: BigInt(l.srcChain), id: BigInt(l.id), destChain: BigInt(l.destChain), amount: BigInt(l.amount) } };
  } catch {
    return null;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * What this browser watches while the page is open: exits (a stop, a take-profit) by position key, limit orders kept
 * until filled (placed again into each call while unfilled; the order's commitment is the current one), and the closes
 * an exit placed (taken back if their call is voided, so the exit can fire again). Nothing of it leaves the browser.
 */
type Keep = { market: number; long: boolean; qty: string; limitUsd: string; margin: string; order: string };
type Watch = { exits: Record<string, Exit>; keeps: Keep[]; closes: string[] };
const WATCH = "luminary.perps.watch";
const NO_WATCH: Watch = { exits: {}, keeps: [], closes: [] };
const loadWatch = (): Watch => {
  try {
    return { ...NO_WATCH, ...(JSON.parse(localStorage.getItem(WATCH) ?? "{}") as Partial<Watch>) };
  } catch {
    return NO_WATCH;
  }
};
const MIN_QTY = 1_000n; // ticket_order: 0.001 of the asset at least
const TICKET_STAKES = [10, 25, 50]; // Tickets mode: the fixed stakes, in USD
const HEDGE_MIN_USD = 10; // HyperCore's smallest order value: a lone order below it cannot be hedged, so it does not fill
const MIN_MARGIN = 1_000_000n; // TicketDesk.minMargin at launch: a smaller remainder is not placed again
const BOOK = new Interface([
  "function stepOf(uint32) view returns (uint256)",
  "function mmOf(uint32) view returns (uint16)",
]);

interface Market {
  id: number;
  coin: string; // the name shown ("NVDA")
  hl: string; // HyperCore's name, the mids' key ("xyz:NVDA")
  maxLevX10: number;
  mmBps: bigint;
  step: bigint; // the liquidation grid's step, micro-USD (TicketBook.stepOf)
  listed: boolean;
  mark: number | null;
  paid: [bigint, bigint]; // funding paid per unit so far, longs and shorts (TicketDesk.paid)
  next: { id: number; callTime: number; live: number } | null;
  interval: number; // seconds between calls
  minOrders: number; // orders a call needs to fill
  maxQty: bigint; // the largest order the hedge can take alone: the smaller of the order cap and the net cap
  lastCall: number | null; // the latest call time the keeper scheduled for this market (any, past or future)
  settlingSince: number | null; // the time of this market's oldest past call still waiting for its settlement
}

const usd = (v: number) =>
  `$${v.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Funding amounts: an hour on a small position is a fraction of a cent. */
const usdFine = (v: number) => `$${v.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
const info = async (body: object) =>
  (
    await fetch("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  ).json();

async function loadMarkets(): Promise<{ markets: Market[]; calls: PastCall[] }> {
  const rpc = rpcFor(NET.rpc);
  const reg = new Contract(NET.registry, REGISTRY, rpc);
  const desk = new Contract(NET.desk, DESK, rpc);
  const book = new Contract(NET.book, BOOK, rpc);
  const [meta, mids] = NET.local
    ? [null, null]
    : await Promise.all([info(STOCKS ? { type: "meta", dex: "xyz" } : { type: "meta" }), info(midsBody)]);
  const now = Math.floor(Date.now() / 1000);
  // the calls of the last 50,000 blocks, about 14 hours (on HyperEVM, from our server's log index): their events give the
  // call history; the scheduled ones, the next call of each market
  const head = await rpc.getBlockNumber();
  const callLogs = await getLogsPaced(rpc, {
    address: NET.desk,
    topics: [CALL_TOPICS],
    fromBlock: Math.max(NET.fromBlock, head - 50_000 + 1),
    toBlock: head,
  });
  const scheduledTopic = DESK.getEvent("CallScheduled")!.topicHash;
  const scheduled = callLogs.filter((l) => l.topics[0] === scheduledTopic);
  const out: Market[] = [];
  const past = pastCalls(callLogs, now, 200);
  for (const id of (await reg.getFunction("marketIds")()) as bigint[]) {
    const m = await reg.getFunction("market")(id);
    if (![1, 2].includes(Number(m.kind)) || !m.listed) continue; // listed Perp and Ticket markets
    const step = BigInt(await book.getFunction("stepOf")(id));
    if (step === 0n) continue; // a market of the other desk: only this desk's book has its grid
    const hl = meta ? (meta.universe[Number(m.coreIndex) % 10_000]?.name as string) : `#${m.coreIndex}`;
    const coin = hl.replace(/^xyz:/, "");
    let next: Market["next"] = null;
    let lastCall: number | null = null;
    for (const l of scheduled) {
      const e = DESK.parseLog(l)!;
      if (Number(e.args.market) !== Number(id)) continue;
      lastCall = Math.max(lastCall ?? 0, Number(e.args.callTime));
      if (Number(e.args.callTime) <= now) continue;
      const c = await desk.getFunction("calls")(e.args.id);
      if (!next || Number(c.callTime) < next.callTime)
        next = { id: Number(e.args.id), callTime: Number(c.callTime), live: Number(c.live) };
    }
    out.push({
      id: Number(id),
      coin,
      hl,
      maxLevX10: Number(m.maxLeverageX10),
      mmBps: BigInt(await book.getFunction("mmOf")(id)),
      step,
      listed: Boolean(m.listed),
      mark: mids
        ? Number(mids[hl])
        : await new Contract(NET.ref, REF, rpc)
            .getFunction("price")(id)
            .then((r) => (r.ok ? Number(r.px) / 1e6 : null))
            .catch(() => null), // local chain: the reference price stands in for HyperCore's mark
      paid: ((await desk.getFunction("paid")(id)) as bigint[]).map(BigInt) as [bigint, bigint],
      next,
      interval: Number(m.callInterval),
      minOrders: Math.max(1, Number(m.minParticipants)),
      maxQty: BigInt(m.orderCap) && BigInt(m.orderCap) < BigInt(m.netCap) ? BigInt(m.orderCap) : BigInt(m.netCap),
      lastCall,
      settlingSince:
        past
          .filter((c) => c.market === Number(id) && c.status === "settling" && c.callTime <= now)
          .reduce<number | null>((t, c) => (t === null || c.callTime < t ? c.callTime : t), null),
    });
  }
  // listed markets only, as above
  const calls = past.filter((c) => out.some((m) => m.id === c.market));
  return { markets: out, calls: calls.slice(0, 20) };
}

const utc = (t: number) => `${new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** What this browser knows of a position: the call it opened in, its fill, leverage at entry and liquidation bucket. */
function PositionDetails({ p, mk, inRecent }: { p: Position; mk?: Market; inRecent: boolean }) {
  const coin = mk?.coin ?? `#${p.market}`;
  const notional = (Number(p.qty) * Number(p.entryPx)) / 1e12;
  const margin = Number(p.margin) / 1e6;
  const edge = mk?.step ? Number(p.bucket * mk.step) / 1e6 : null;
  const row = (k: string, v: React.ReactNode) => (
    <div style={{ display: "flex", gap: 12 }}>
      <span className="muted" style={{ minWidth: 150 }}>
        {k}
      </span>
      <span>{v}</span>
    </div>
  );
  return (
    <div style={{ display: "grid", gap: 6 }}>
      {row(
        "Opened",
        p.opened ? (
          <>
            in call {inRecent ? <a href={`#call-${p.opened.call}`}>#{p.opened.call}</a> : `#${p.opened.call}`} ·{" "}
            {utc(p.opened.at)}
            {!inRecent && <span className="muted"> (older than the recent calls listed)</span>}
          </>
        ) : (
          <span className="muted">its opening order was not found in this account&apos;s history</span>
        ),
      )}
      {row("Filled at", `${usd(Number(p.entryPx) / 1e6)} for ${Number(p.qty) / 1e6} ${coin} (${usd(notional)})`)}
      {row("Margin", `${usd(margin)} · ${(notional / margin).toFixed(2)}x at entry`)}
      {row(
        "Liquidation bucket",
        p.long && p.bucket === 0n
          ? "none: fully covered, never liquidated"
          : `#${p.bucket}${edge !== null ? `: the whole bucket is liquidated once the reference is ${p.long ? "at or below" : "at or above"} ${usd(edge)}` : ""}`,
      )}
      <p className="ticket-note muted" style={{ margin: 0 }}>
        When its call settled, the position&apos;s side and liquidation bucket went on chain, as every new position&apos;s do; its
        size, margin and owner did not. These details come from your own sealed order and its result, read in this browser.
      </p>
    </div>
  );
}

export default function V2Perps() {
  return (
    <main className="landing editorial-page">
      <SiteHeader active="perps" />
      <section className="section-wrap stats-page">
        <p className="eyebrow orange">LUMINARY V2 · PRIVATE PERPS ON HYPEREVM</p>
        <h1>Trade perps without showing your hand.</h1>
        {STOCKS_LIVE && (
          <nav aria-label="Markets" style={{ display: "flex", gap: 8, margin: "4px 0 14px" }}>
            {/* each desk is its own page load: the page's desk is chosen once, when it loads */}
            <Button variant={STOCKS ? "outline" : "default"} onClick={() => STOCKS && window.location.assign("/v2/perps")}>
              Crypto
            </Button>
            <Button variant={STOCKS ? "default" : "outline"} onClick={() => !STOCKS && window.location.assign("/v2/perps?m=stocks")}>
              Stocks
            </Button>
          </nav>
        )}
        <p className="muted">
          {STOCKS
            ? "NVDA and TSLA perpetuals (HyperCore's xyz stock perps, open around the clock) with up to 2x leverage."
            : "BTC and ETH perpetuals with up to 2x leverage."} Your orders are sealed and proven on your
          device, and every order in a call fills at one price, even when it is the only one. Luminary
          hedges the net of each call on HyperCore, in public: an order alone in its call shows there as
          that net, never who placed it.
        </p>
        {!LIVE && !import.meta.env.DEV ? (
          <section className="panel v2-board">
            <p className="ticket-note" style={{ padding: "18px 22px" }}>
              Private perps are not open yet. They are being tested on HyperEVM mainnet with tiny
              caps; this page opens when they launch.
            </p>
          </section>
        ) : (
          <PerpsApp />
        )}
        <HedgeDesk />
      </section>
      <SiteFooter />
    </main>
  );
}

function PerpsApp() {
  const [markets, setMarkets] = useState<Market[] | null>(null);
  const [calls, setCalls] = useState<PastCall[] | null>(null);
  const [H, setH] = useState<V2LiveAccount | null>(null);
  const [E, setE] = useState<V2LiveAccount | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ market: "", long: true, sizeUsd: "20", lev: "2", move: "10", limit: "", keep: false, ticket: true, stake: 25 });
  const [, setTick] = useState(0);
  // the position whose margin is being changed (its commitment), and the dollar amount typed
  const [adj, setAdj] = useState<{ key: string; usd: string } | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  useEffect(() => setPending(loadPending()), []);
  const [watch, setWatchState] = useState<Watch>(NO_WATCH);
  useEffect(() => setWatchState(loadWatch()), []);
  const setWatch = (f: (w: Watch) => Watch) =>
    setWatchState((w) => {
      const n = f(w);
      localStorage.setItem(WATCH, JSON.stringify(n));
      return n;
    });
  // the position whose funding history is open (its commitment), and the times of the blocks its accruals are in
  const [fund, setFund] = useState<string | null>(null);
  const [details, setDetails] = useState<string | null>(null); // the position whose details are open
  const [blockTimes, setBlockTimes] = useState<Record<number, number>>({});
  const timeOf = (block: number) => {
    if (blockTimes[block] === undefined)
      void rpcFor(NET.rpc)
        .getBlock(block)
        .then((b) => b && setBlockTimes((t) => ({ ...t, [block]: b.timestamp })))
        .catch(() => {});
    return blockTimes[block];
  };
  // the position whose exits are being set (its key), and the prices typed
  const [ex, setEx] = useState<{ key: string; stop: string; take: string } | null>(null);
  // HyperCore's mids every 5 s: the marks the Markets table and each position's P&L are read at (none on the local chain)
  const [mids, setMids] = useState<Record<string, number>>({});
  useEffect(() => {
    if (NET.local) return;
    let live = true;
    const t = () =>
      info(midsBody)
        .then((m: Record<string, string>) => {
          if (live) setMids(Object.fromEntries(Object.entries(m).map(([k, v]) => [k, Number(v)])));
        })
        .catch(() => {});
    t();
    const i = setInterval(t, 5_000);
    return () => {
      live = false;
      clearInterval(i);
    };
  }, []);
  const markOf = (x?: Market) => (x ? (mids[x.hl] ?? x.mark) : null);
  // the countdown's clock, a second at a time
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const i = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(i);
  }, []);

  useEffect(() => {
    let live = true;
    const t = () =>
      void loadMarkets()
        .then(
          ({ markets: m, calls: past }) =>
            live &&
            (setMarkets(m),
            setCalls(past),
            setForm((f) =>
              f.market
                ? f
                : { ...f, market: String(m.find((x) => x.listed)?.id ?? m[0]?.id ?? "") },
            )),
        )
        .catch((e) => {
          console.error("perps markets", e);
          if (live) (setMarkets([]), setCalls([]));
        });
    t();
    const i = setInterval(t, 30_000);
    return () => {
      live = false;
      clearInterval(i);
    };
  }, []);

  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(
        String(
          (e as { shortMessage?: string; message?: string }).shortMessage ??
            (e as Error).message ??
            e,
        ).slice(0, 300),
      );
    }
    setBusy(null);
  };

  const refresh = useCallback(async () => {
    if (H) await (await H.sync()).syncPerps(NET.desk, NET.fromBlock);
    if (E) await E.sync();
    setTick((x) => x + 1);
  }, [H, E]);

  const unlock = () =>
    run("Unlocking: one signature, then reading the pools", async () => {
      await ready();
      const rpc = new JsonRpcProvider(NET.rpc, undefined, { staticNetwork: true });
      let wallet: string;
      let sign: (m: string) => Promise<string>;
      let fromWallet: (to: string, data: string, value?: bigint) => Promise<string>;
      if (NET.local) {
        const w = HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(ANVIL), "m/44'/60'/0'/0/3").connect(
          rpc,
        );
        wallet = w.address;
        sign = (m) => w.signMessage(m);
        fromWallet = async (to, data, value = 0n) => {
          const r = await (await w.sendTransaction({ to, data, value })).wait();
          if (r?.status !== 1) throw new Error("reverted");
          return r.hash;
        };
      } else {
        const { injectedWallet } = await import("@/lib/luminary-client");
        const { BrowserProvider } = await import("ethers");
        const eth = injectedWallet();
        if (!eth) throw new Error("No wallet found in this browser");
        await eth.request({ method: "eth_requestAccounts" });
        // the wallet only sends on Elysium (a margin deposit and its approval): everything else goes through the relayer
        const toElysium = async () => {
          try {
            await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_HEX }] });
          } catch (e) {
            if ((e as { code?: number }).code !== 4902) throw e;
            await eth.request({
              method: "wallet_addEthereumChain",
              params: [{ chainId: CHAIN_HEX, chainName: CONFIG.chainName, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: [CONFIG.rpcUrl], blockExplorerUrls: [CONFIG.explorer] }],
            });
          }
        };
        await toElysium();
        const signer = await new BrowserProvider(eth as never).getSigner();
        wallet = await signer.getAddress();
        sign = (m) => signer.signMessage(m);
        fromWallet = async (to, data, value = 0n) => {
          await toElysium();
          const r = await (await signer.sendTransaction({ to, data, value })).wait();
          if (r?.status !== 1) throw new Error("The transaction failed on chain.");
          return r.hash;
        };
      }
      // the relayer sends everything on HyperEVM (and lane-outs on Elysium); deposits come from the wallet
      const relay = (net: "hyperevm" | "elysium") => async (to: string, data: string) => {
        const r = (await (
          await fetch("/api/v2/relay", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ data, to, net }),
          })
        ).json()) as { ok: boolean; data?: { tx: string }; error?: string };
        if (!r.ok || !r.data) throw new Error(r.error ?? "the relayer did not answer");
        return r.data.tx;
      };
      const keys = keysFromSignature(await sign(KEY_MESSAGE));
      const h = new V2LiveAccount(keys, wallet, {
        prove: proveIn,
        operatorViewPub: NET.operator,
        operatorPqPub: NET.operatorPq,
        rpcUrl: NET.rpc,
        chainId: NET.chainId,
        pool: NET.pool,
        fromBlock: NET.fromBlock,
        send: NET.local ? fromWallet : relay("hyperevm"),
      });
      setH(await (await h.sync()).syncPerps(NET.desk, NET.fromBlock));
      if (NET.poolE) {
        const e = new V2LiveAccount(keys, wallet, {
          prove: proveIn,
          operatorViewPub: NET.operatorE,
          operatorPqPub: NET.operatorPqE,
          rpcUrl: NET.rpcE,
          chainId: NET.chainE,
          pool: NET.poolE,
          // Elysium's pool screens what leaves it: the approved deposits, as V2 spot reads them
          association: NET.local
            ? undefined
            : async () =>
                ((await (await fetch("/api/v2/association")).json()) as { data: { association: { root: string; labels: string[] } | null } }).data
                  .association,
          // the relayer sends lane calls and pool transfers and withdrawals; deposits and approvals come from the wallet
          send: async (to, data, value = 0n) =>
            NET.local ||
            value !== 0n ||
            !(to.toLowerCase() === NET.laneE.toLowerCase() || (to.toLowerCase() === NET.poolE.toLowerCase() && data.startsWith(TRANSACT)))
              ? fromWallet(to, data, value)
              : relay("elysium")(to, data),
        });
        setE(await e.sync());
      }
    });

  const m = markets?.find((x) => String(x.id) === form.market);
  const marginH = H?.balance(BigInt(NET.usdc), MARGIN);
  const marginE = NET.usdcE ? E?.balance(BigInt(NET.usdcE), MARGIN) : undefined;
  const fmt = (v?: bigint) => (v === undefined ? "—" : usd(Number(v) / 1e6));
  // the order sizes this market takes at the order's limit (as place() sizes it): 0.001 of the asset to its largest
  const limNow = Number(form.limit.trim() || NaN);
  const atPx = limNow > 0 ? limNow : (m?.mark || (NET.local ? 60_000 : 0)) * (form.long ? 1.005 : 0.995);
  const range = m && atPx > 0 ? { min: Math.ceil(atPx * 0.001 * 100) / 100, max: Math.floor((atPx * Number(m.maxQty)) / 1e4) / 100 } : null;
  const sizeNow = Number(form.sizeUsd);
  const outside = !!range && sizeNow > 0 && (sizeNow < range.min || sizeNow > range.max);

  // Tickets: a fixed stake at the market's top leverage, as a market order. The stake is the whole margin, so it is the
  // most the ticket can lose (a position's value never goes below zero); it ends when the price reaches its bucket.
  const tLev = m ? m.maxLevX10 / 10 : 2;
  const tMark = m?.mark || (NET.local ? 60_000 : 0);
  const tLimit = tMark * (form.long ? 1.005 : 0.995);
  const ticketFor = (stake: number) => {
    if (!m || !(tMark > 0)) return null;
    // a short keeps 1% more margin than its size / leverage (see place()), so its size is a little smaller
    const qty = BigInt(Math.floor(((stake * tLev) / (form.long ? 1 : 1.01) / tLimit) * 1e6));
    const margin = BigInt(Math.round(stake * 1e6));
    const fits = qty >= MIN_QTY && qty <= m.maxQty;
    const bucket = fits ? liqBucket(form.long, qty, BigInt(Math.round(tMark * 1e6)), margin, m.step, m.mmBps) : 0n;
    return { stake, qty, margin, fits, endsAt: Number(bucket * m.step) / 1e6 };
  };
  const tickets = TICKET_STAKES.map(ticketFor);
  const ticket = tickets.find((t) => t?.stake === form.stake) ?? null;

  const placeTicket = () =>
    run("Placing a sealed ticket (proven on this device)", async () => {
      if (!H || !m?.next) throw new Error("no call is collecting orders for this market yet");
      if (!ticket) throw new Error("no price from HyperCore right now");
      if (!ticket.fits) throw new Error(`a ${usd(ticket.stake)} ticket does not fit ${m.coin}-PERP's order range right now`);
      await H.openPerp(NET.desk, m.next.id, {
        long: form.long,
        qty: ticket.qty,
        limitUsd: BigInt(Math.round(tLimit * 1e6)),
        margin: ticket.margin,
      });
      await refresh();
    });

  const place = () =>
    run("Placing a sealed order (proven on this device)", async () => {
      if (!H || !m?.next) throw new Error("no call is collecting orders for this market yet");
      const mark = m.mark ?? 0;
      if (!mark && !NET.local) throw new Error("no price from HyperCore right now");
      const px = mark || 60_000;
      const lim = form.limit.trim() ? Number(form.limit) : null;
      if (lim !== null && !(lim > 0)) throw new Error("the limit price must be a number above 0");
      const limit = lim ?? px * (form.long ? 1.005 : 0.995); // a market order: 0.5% through the mark
      const size = Number(form.sizeUsd);
      // sized at the limit, so a long that fills (at or below it) stays within the leverage; a short fills at or above its
      // limit, so it keeps 1% more margin and can still fill up to 1% above it
      const qty = BigInt(Math.floor((size / limit) * 1e6));
      if (qty < MIN_QTY) throw new Error(`the smallest order is 0.001 of the asset: about ${usd(limit * 0.001)} here`);
      // over the net cap, CoreDesk refuses the hedge and the call is abandoned (all reclaim): refuse it here instead
      if (qty > m.maxQty)
        throw new Error(`the largest order is ${Number(m.maxQty) / 1e6} ${m.coin}: about ${usd((limit * Number(m.maxQty)) / 1e6)} here`);
      const margin = BigInt(Math.ceil((size / Number(form.lev)) * (form.long ? 1 : 1.01) * 1e6));
      const limitUsd = BigInt(Math.round(limit * 1e6));
      const order = await H.openPerp(NET.desk, m.next.id, { long: form.long, qty, limitUsd, margin });
      if (lim !== null && form.keep)
        setWatch((w) => ({
          ...w,
          keeps: [...w.keeps, { market: m.id, long: form.long, qty: String(qty), limitUsd: String(limitUsd), margin: String(margin), order: String(order) }],
        }));
      await refresh();
    });

  const close = (p: Position) =>
    run("Closing the position (proven on this device)", async () => {
      const next = markets?.find((x) => x.id === p.market)?.next;
      if (!H || !next) throw new Error("no call is collecting orders for this market yet");
      await H.closePerp(NET.desk, next.id, p);
      await refresh();
    });

  // a liquidated position: what was left of it at the liquidation's price comes back as margin
  const claim = (p: Position) =>
    run("Claiming what is left of the liquidated position (proven on this device)", async () => {
      if (!H) return;
      await H.claimPerp(NET.desk, p);
      await refresh();
    });

  // add margin to a position from a margin note, or take some out as one
  const adjust = (p: Position, add: boolean) =>
    run(add ? "Adding margin (proven on this device)" : "Taking margin out (proven on this device)", async () => {
      if (!H || !adj) return;
      await H.adjustPerp(NET.desk, p, add, parseUnits(adj.usd || "0", 6));
      setAdj(null);
      await refresh();
    });

  // an order still in its call: cancelled before the call, or taken back once the call was voided (or not settled in time)
  const takeBackOrder = (o: PerpOrder) =>
    run(
      o.status === "voided" ? "Taking the order back (proven on this device)" : "Cancelling the order (proven on this device)",
      async () => {
        if (!H) return;
        await H.takeBackPerp(NET.desk, o);
        await refresh();
      },
    );

  // margin into Elysium's pool from the wallet, and out of it to the wallet (sent by the relayer)
  const depositMargin = () =>
    run("Depositing margin on Elysium from your wallet", async () => {
      if (!E || !NET.usdcE) throw new Error("the Elysium pool is not set up");
      await E.deposit(BigInt(NET.usdcE), parseUnits(form.move, 6), MARGIN);
      await refresh();
    });
  const withdrawMargin = () =>
    run("Withdrawing margin from Elysium to your wallet (proven on this device)", async () => {
      if (!E || !NET.usdcE) throw new Error("the Elysium pool is not set up");
      await (await E.sync()).withdraw(BigInt(NET.usdcE), parseUnits(form.move, 6), E.wallet, MARGIN);
      await refresh();
    });

  // the attested lane becomes a margin note on its destination (once the team's lane key has attested it there)
  const finishLane = async (p: Pending) => {
    const dst = p.to === "H" ? H : E;
    const d = SIDE[p.to];
    if (!dst) throw new Error("unlock first");
    const status = new Contract(d.lane, LANE, rpcFor(d.rpc)).getFunction("status");
    const h = laneHash(p.lane);
    setBusy(`Waiting for the lane to be attested on ${d.name} (about a minute)`);
    let s = 0;
    for (let i = 0; i < 90 && (s = Number(await status(h))) === 0; i++) await sleep(10_000);
    if (s === 0)
      throw new Error("the lane is not attested yet (the day's lane cap may be reached): Finish the move later, your margin waits on the lane");
    if (s === 1) {
      setBusy("Completing the lane (proven on this device)");
      await dst.completeLane(d.lane, p.lane, p.j);
    }
    savePending(null);
    setPending(null);
    await refresh();
  };

  // margin over the lane, to perps (H) or back to Elysium (E): a note of exactly the amount (split off first), a lane-out
  // paying a fresh exit address of this account, then completed on the other side
  const move = (to: "E" | "H") =>
    run(to === "H" ? "Moving margin to perps over the lane (several steps)" : "Moving margin back to Elysium over the lane (several steps)", async () => {
      const [src, s, d] = to === "H" ? [E, SIDE.E, SIDE.H] : [H, SIDE.H, SIDE.E];
      if (!src || !E || !H || !NET.laneE || !s.usdc) throw new Error("the lane is not open yet");
      if (pending) throw new Error("finish the move already on the lane first");
      const amount = parseUnits(form.move, 6);
      const usdc = BigInt(s.usdc);
      await src.sync(); // margin that arrived since the last refresh counts
      if (!src.exact(usdc, amount, MARGIN)) {
        setBusy(`Splitting off ${usd(Number(amount) / 1e6)} of margin (proven on this device)`);
        await src.split(usdc, amount, MARGIN);
        for (let i = 0; i < 60 && !(await src.sync()).exact(usdc, amount, MARGIN); i++) await sleep(10_000);
      }
      setBusy("Sending it over the lane (proven on this device)");
      const j = await src.nextExit([
        { desk: NET.laneE, rpcUrl: NET.rpcE },
        { desk: NET.laneH, rpcUrl: NET.rpc, fromBlock: NET.fromBlock },
      ]);
      const { tx, exit } = await src.laneOut(s.lane, { chainId: d.chainId, desk: d.lane, asset: d.usdc }, usdc, amount, MARGIN, j);
      // the lane as the source desk recorded it, read from the lane-out's own receipt (no log search)
      const r = await rpcFor(s.rpc).waitForTransaction(tx);
      const ev = r?.logs
        .filter((l) => getAddress(l.address) === getAddress(s.lane))
        .map((l) => LANE.parseLog(l))
        .find((e) => e?.name === "LaneOut");
      if (!ev) throw new Error("the lane-out is not in its transaction");
      const lane: Lane = {
        srcChain: BigInt(s.chainId),
        srcDesk: getAddress(s.lane),
        srcAsset: getAddress(s.usdc),
        id: ev.args.id as bigint,
        destChain: BigInt(d.chainId),
        destDesk: getAddress(d.lane),
        destAsset: getAddress(d.usdc),
        kind: Number(MARGIN),
        amount,
        exit,
      };
      if (laneHash(lane) !== ev.args.lane) throw new Error("the lane-out does not match what was sent");
      const p = { to, j, lane };
      savePending(p);
      setPending(p);
      await finishLane(p);
    });
  const finish = () => run("Finishing the move over the lane", async () => pending && finishLane(pending));
  // only this account's own lane (its exit address)
  const mine = pending && H && H.exitAddress(pending.j) === getAddress(pending.lane.exit) ? pending : null;

  // exits and kept limit orders, watched every 10 s while the page is open (one action at a time): a voided order this
  // page placed is taken back first, then a kept limit order that did not fill (or filled in part) is placed again into
  // its market's next call, then a position whose mark reached its stop or take-profit is closed in the next call
  const step = async () => {
    if (!H || !markets || busy) return;
    const exits = Object.entries(watch.exits);
    if (!exits.length && !watch.keeps.length) return;
    if (nowSec % 60 === 0) return refresh(); // settlements are read by a sync
    const byC = new Map(H.perpOrders.map((o) => [String(o.commitment), o]));
    const voided = [...watch.keeps.map((k) => k.order), ...watch.closes].map((c) => byC.get(c)).find((o) => o?.status === "voided");
    if (voided) return takeBackOrder(voided);
    for (const k of watch.keeps) {
      const o = byC.get(k.order);
      if (!o || o.status === "resting" || o.status === "voided") continue;
      const [qty, margin] = [BigInt(k.qty), BigInt(k.margin)];
      const left = o.status === "cancelled" ? 0n : o.status === "reclaimed" ? qty : o.filled === null ? null : qty - o.filled;
      if (left === null) continue; // its result is not read yet
      const rest = (margin * left) / qty;
      if (left < MIN_QTY || rest < MIN_MARGIN) {
        // filled (what is left is under the smallest order), or cancelled by hand
        setWatch((w) => ({ ...w, keeps: w.keeps.filter((x) => x.order !== k.order) }));
        continue;
      }
      const next = markets.find((x) => x.id === k.market)?.next;
      // its margin came back as a note: wait until the note is in the tree
      if (!next || !H.notes.some((n) => n.kind === MARGIN && n.inTree && !n.spent && n.amount >= rest)) continue;
      return run(`Placing the limit order again, into call #${next.id} (proven on this device)`, async () => {
        const order = await H.openPerp(NET.desk, next.id, { long: k.long, qty: left, limitUsd: BigInt(k.limitUsd), margin: rest });
        setWatch((w) => ({ ...w, keeps: w.keeps.map((x) => (x.order === k.order ? { ...x, qty: String(left), margin: String(rest), order: String(order) } : x)) }));
        await refresh();
      });
    }
    for (const [key, e] of exits) {
      const p = H.positions.find((x) => positionKey(x) === key);
      const closing = H.perpOrders.some(
        (o) => o.close && (o.status === "resting" || o.status === "voided") && positionKey({ market: o.market, ...o.order }) === key,
      );
      // over only on evidence (liquidated, or closed in History), never because a sync missed it
      const [mkt, side, entry] = key.split(":");
      const ended = H.perpHistory.some((h) => String(h.market) === mkt && (h.long ? "L" : "S") === side && String(h.entryPx) === entry);
      if (!p || p.liquidated) {
        if (!closing && (p?.liquidated || ended))
          setWatch((w) => ({ ...w, exits: Object.fromEntries(Object.entries(w.exits).filter(([k]) => k !== key)) }));
        continue;
      }
      const mk = markets.find((x) => x.id === p.market);
      const mark = markOf(mk);
      const hit = mark && !closing && p.inTree ? exitHit(p.long, mark, e) : null;
      if (!hit || !mk?.next) continue;
      const next = mk.next;
      return run(`${hit === "stop" ? "Stop" : "Take-profit"} reached at ${usd(mark!)}: closing the position in call #${next.id} (proven on this device)`, async () => {
        const order = await H.closePerp(NET.desk, next.id, p);
        setWatch((w) => ({ ...w, closes: [...w.closes.filter((c) => byC.has(c) && ["resting", "voided"].includes(byC.get(c)!.status)), String(order)] }));
        await refresh();
      });
    }
  };
  useEffect(() => {
    if (nowSec % 10 === 0) void step();
  }, [nowSec]); // eslint-disable-line react-hooks/exhaustive-deps
  const watching = Object.keys(watch.exits).length + watch.keeps.length;

  const saveExit = (p: Position) => {
    if (!ex) return;
    const mark = markOf(markets?.find((x) => x.id === p.market));
    const e: Exit = { stop: ex.stop.trim() ? Number(ex.stop) : undefined, take: ex.take.trim() ? Number(ex.take) : undefined };
    const problem = !mark ? "no mark right now" : exitProblem(p.long, mark, e);
    if (problem) return setError(`Exit not set: ${problem}.`);
    setError(null);
    setWatch((w) => {
      const exits = { ...w.exits };
      if (e.stop || e.take) exits[ex.key] = e;
      else delete exits[ex.key];
      return { ...w, exits };
    });
    setEx(null);
  };

  // open positions whose mark is within 5% of their liquidation level (or past it): warned about at the top of the account
  const atRisk = (H?.positions ?? []).flatMap((p) => {
    const mk = markets?.find((x) => x.id === p.market);
    const mark = markOf(mk);
    if (p.liquidated || !mark || !mk) return [];
    const liq = liqLevel(p.long, p.qty, p.entryPx, p.margin, mk.mmBps);
    const away = liqDistance(p.long, liq, mark);
    return away !== null && away < 0.05 ? [{ p, coin: mk.coin, mark, liq, away }] : [];
  });

  return (
    <>
      <section className="panel v2-board">
        <div className="panel-title">
          <div>
            <Activity size={17} />
            <h2>Markets</h2>
          </div>
          <span className="tiny-label">{NET.local ? "LOCAL CHAIN" : "HYPEREVM"}</span>
        </div>
        {markets?.map((x) => {
          const st = keeperState(x.lastCall, x.settlingSince, x.interval, nowSec);
          if (st === "running") return null;
          const at = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");
          return (
            <p key={x.id} className="ticket-note verify-bad" style={{ padding: "0 22px 12px", justifyContent: "flex-start", fontSize: 13 }}>
              {st === "paused"
                ? `${x.coin}-PERP calls are paused: the keeper that schedules and settles them has not scheduled one ${
                    x.lastCall ? `since ${at(x.lastCall)} UTC` : "lately"
                  }. Orders and tickets can be placed again when it resumes; an order still in a past call can be taken back once that call is voided or abandoned.`
                : `${x.coin}-PERP is running late: its call from ${at(x.settlingSince!)} UTC is still settling. If a pinned call is not settled within two hours, anyone can abandon it and every order in it can be taken back.`}
            </p>
          );
        })}
        {!markets ? (
          <p className="ticket-note" style={{ padding: "0 22px 18px" }}>
            Reading the markets…
          </p>
        ) : markets.length === 0 ? (
          <p className="ticket-note" style={{ padding: "0 22px 18px" }}>
            No perps market is listed yet.
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Market</TableHead>
                <TableHead>Mark (HyperCore)</TableHead>
                <TableHead>Leverage</TableHead>
                <TableHead>Next call</TableHead>
                <TableHead>Sealed orders in it</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {markets.map((x) => (
                <TableRow key={x.id}>
                  <TableCell>
                    <strong>{x.coin}-PERP</strong>
                  </TableCell>
                  <TableCell>{markOf(x) ? usd(markOf(x)!) : "—"}</TableCell>
                  <TableCell>up to {(x.maxLevX10 / 10).toFixed(0)}x</TableCell>
                  <TableCell>
                    {(() => {
                      const n = nextCallAt(x.next?.callTime ?? null, x.interval, nowSec);
                      if (keeperState(x.lastCall, x.settlingSince, x.interval, nowSec) === "paused")
                        return <span className="verify-bad">Paused</span>;
                      return (
                        <>
                          {x.next && n.scheduled ? `#${x.next.id} · ` : ""}
                          {new Date(n.at * 1000).toISOString().slice(11, 16)} UTC ·{" "}
                          <strong className="perps-countdown">in {clock(n.at - nowSec)}</strong>
                          {!n.scheduled && <span className="muted"> (being scheduled)</span>}
                        </>
                      );
                    })()}
                  </TableCell>
                  <TableCell>
                    {x.next && nextCallAt(x.next.callTime, x.interval, nowSec).scheduled
                      ? `${x.next.live} of ${x.minOrders} needed`
                      : `0 of ${x.minOrders} needed`}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>

      <section className="panel v2-board">
        <div className="panel-title">
          <div>
            <History size={17} />
            <h2>Recent calls</h2>
          </div>
          <span className="tiny-label">PUBLIC</span>
        </div>
        <p className="ticket-note" style={{ padding: "0 22px 12px" }}>
          <span>
          Every order in a call fills at the same price. One order is enough: the desk takes the other side and hedges
          it on HyperCore (it cannot hedge under HyperCore&apos;s $10 minimum, so a lone order below that comes back
          unfilled). A call with no order is voided. Until two minutes before its call, an order can be cancelled. Each
          call&apos;s net (buys minus sells) is public, hedged on HyperCore: when an order is alone in its call, that net
          is its side and size, never who placed it. <a href="/docs#perps">What is public</a>.
          </span>
        </p>
        {!calls ? (
          <p className="ticket-note" style={{ padding: "0 22px 18px" }}>
            Reading the calls…
          </p>
        ) : calls.length === 0 ? (
          <p className="ticket-note" style={{ padding: "0 22px 18px" }}>
            No call has come due in the last 14 hours.
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Call</TableHead>
                <TableHead>Market</TableHead>
                <TableHead>Result</TableHead>
                <TableHead>Orders</TableHead>
                <TableHead>Net</TableHead>
                <TableHead>Hedge on HyperCore</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {calls.map((c) => {
                const coin = markets?.find((x) => x.id === c.market)?.coin ?? `#${c.market}`;
                const size = (v: number) => `${Math.abs(v).toLocaleString("en", { maximumFractionDigits: 6 })} ${coin}`;
                return (
                  <TableRow key={c.id} id={`call-${c.id}`}>
                    <TableCell>
                      #{c.id} · {new Date(c.callTime * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC
                    </TableCell>
                    <TableCell>
                      <strong>{coin}-PERP</strong>
                    </TableCell>
                    <TableCell>
                      {c.status === "settled" ? `Filled at ${usd(c.refPx!)}` : c.status === "voided" ? "Voided, nothing filled" : "Clearing"}
                    </TableCell>
                    <TableCell>{c.orders ?? "—"}</TableCell>
                    <TableCell>
                      {c.status !== "settled" ? "—" : !c.net ? "Even" : `${c.net > 0 ? "Buy" : "Sell"} ${size(c.net)}`}
                    </TableCell>
                    <TableCell>
                      {c.status !== "settled" ? "—" : c.hedged ? `${size(c.hedged)} at ${usd(c.hedgePx!)}` : "None"}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </section>

      <section className="panel v2-board">
        <div className="panel-title">
          <div>
            <LockKeyhole size={17} />
            <h2>Your perps account</h2>
          </div>
          <span className="tiny-label">PRIVATE</span>
        </div>
        <div style={{ padding: "0 22px 18px", display: "grid", gap: 12 }}>
          {!H ? (
            <Button className="main-button" disabled={!!busy} onClick={() => void unlock()}>
              {NET.local ? "Unlock (local dev wallet)" : "Connect wallet and unlock"}
            </Button>
          ) : (
            <>
              {atRisk.map(({ p, coin, mark, liq, away }) => (
                <div
                  key={String(p.commitment)}
                  role="alert"
                  className="verify-bad"
                  style={{ border: "1px solid #ff6b5766", background: "#ff6b5712", borderRadius: 8, padding: "10px 14px", display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}
                >
                  <span style={{ flex: 1, minWidth: 240 }}>
                    <strong>
                      {coin}-PERP {p.long ? "long" : "short"} is{" "}
                      {away <= 0 ? "at its liquidation level" : `${(away * 100).toFixed(1)}% from liquidation`}.
                    </strong>{" "}
                    Mark {usd(mark)}, liquidation {usd(Number(liq) / 1e6)}; anyone can liquidate it up to one grid step before
                    that level. Add margin to move it away, or close it.
                  </span>
                  <Button
                    variant="outline"
                    disabled={!!busy || !p.inTree}
                    onClick={() => {
                      setAdj({ key: String(p.commitment), usd: "" });
                      document.getElementById(`pos-${p.commitment}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
                    }}
                  >
                    Add margin
                  </Button>
                  <Button variant="outline" disabled={!!busy || !p.inTree} onClick={() => void close(p)}>
                    Close
                  </Button>
                </div>
              ))}
              <p className="ticket-note">
                Perps margin <strong>{fmt(marginH?.spendable)}</strong>
                {marginH?.waiting ? ` (+${fmt(marginH.waiting)} arriving)` : ""} · Elysium margin{" "}
                <strong>{fmt(marginE?.spendable)}</strong>
                {marginE?.waiting ? ` (+${fmt(marginE.waiting)} arriving)` : ""}
              </p>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <Input
                  style={{ maxWidth: 120 }}
                  value={form.move}
                  onChange={(e) => setForm((f) => ({ ...f, move: e.target.value }))}
                  aria-label="Margin to move, USDC"
                />
                <Button variant="outline" disabled={!!busy || !NET.usdcE} onClick={() => void depositMargin()}>
                  Deposit
                </Button>
                <Button variant="outline" disabled={!!busy || !NET.laneE || !!mine} onClick={() => void move("H")}>
                  <ArrowDownToLine size={14} /> Move to perps
                </Button>
                <Button variant="outline" disabled={!!busy || !NET.laneE || !!mine} onClick={() => void move("E")}>
                  <ArrowUpFromLine size={14} /> Move back
                </Button>
                <Button variant="outline" disabled={!!busy || !NET.usdcE} onClick={() => void withdrawMargin()}>
                  Withdraw
                </Button>
                {!NET.laneE && <small className="muted">The Elysium lane opens at launch.</small>}
              </div>
              {mine && (
                <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                  <span>
                    {usd(Number(mine.lane.amount) / 1e6)} is on the lane to {SIDE[mine.to].name}.
                  </span>
                  <Button variant="outline" disabled={!!busy} onClick={() => void finish()}>
                    Finish the move
                  </Button>
                </div>
              )}
              <small className="muted">
                USDC amount. Deposit and Withdraw are on Elysium: a deposit comes from your wallet, a withdrawal is sent to it by
                the relayer. Moving over the lane takes about a minute (the team&apos;s lane key attests it) and is capped at $10
                a day each way across all users; your wallet does not appear.
              </small>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <Button
                  variant={form.ticket ? "default" : "outline"}
                  onClick={() => setForm((f) => ({ ...f, ticket: true }))}
                >
                  Ticket
                </Button>
                <Button
                  variant={!form.ticket ? "default" : "outline"}
                  onClick={() => setForm((f) => ({ ...f, ticket: false }))}
                >
                  Custom order
                </Button>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <select
                  value={form.market}
                  onChange={(e) => setForm((f) => ({ ...f, market: e.target.value }))}
                  aria-label="Market"
                >
                  {markets?.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.coin}-PERP
                    </option>
                  ))}
                </select>
                <Button
                  variant={form.long ? "default" : "outline"}
                  onClick={() => setForm((f) => ({ ...f, long: true }))}
                >
                  <TrendingUp size={14} /> Long
                </Button>
                <Button
                  variant={!form.long ? "default" : "outline"}
                  onClick={() => setForm((f) => ({ ...f, long: false }))}
                >
                  <TrendingDown size={14} /> Short
                </Button>
                {form.ticket && (
                  <>
                    {tickets.map((t, i) => (
                      <Button
                        key={TICKET_STAKES[i]}
                        variant={form.stake === TICKET_STAKES[i] ? "default" : "outline"}
                        disabled={!!t && !t.fits}
                        onClick={() => setForm((f) => ({ ...f, stake: TICKET_STAKES[i]! }))}
                        aria-label={`Stake ${usd(TICKET_STAKES[i]!)}`}
                      >
                        ${TICKET_STAKES[i]}
                      </Button>
                    ))}
                    <span className="muted">{tLev}x</span>
                    <Button
                      className="main-button"
                      disabled={!!busy || !m?.next || !ticket?.fits}
                      onClick={() => void placeTicket()}
                    >
                      Place sealed ticket
                    </Button>
                  </>
                )}
                {!form.ticket && (
                <>
                <Input
                  style={{ maxWidth: 110 }}
                  value={form.sizeUsd}
                  onChange={(e) => setForm((f) => ({ ...f, sizeUsd: e.target.value }))}
                  aria-label="Size in USD"
                />
                <select
                  value={form.lev}
                  onChange={(e) => setForm((f) => ({ ...f, lev: e.target.value }))}
                  aria-label="Leverage"
                >
                  <option value="1">1x</option>
                  <option value="2">2x</option>
                </select>
                <Input
                  style={{ maxWidth: 130 }}
                  inputMode="decimal"
                  placeholder="Limit (market)"
                  value={form.limit}
                  onChange={(e) => setForm((f) => ({ ...f, limit: e.target.value }))}
                  aria-label="Limit price in USD"
                />
                {form.limit.trim() && (
                  <label className="muted" style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="checkbox"
                      checked={form.keep}
                      onChange={(e) => setForm((f) => ({ ...f, keep: e.target.checked }))}
                    />
                    Until filled
                  </label>
                )}
                <Button
                  className="main-button"
                  disabled={!!busy || !m?.next}
                  onClick={() => void place()}
                >
                  Place sealed order
                </Button>
                </>
                )}
              </div>
              {m && keeperState(m.lastCall, m.settlingSince, m.interval, nowSec) === "paused" && (
                <small className="verify-bad" style={{ display: "block" }}>
                  No call is open for {m.coin}-PERP: its calls are paused (see Markets above), so nothing can be placed
                  until the keeper resumes.
                </small>
              )}
              {form.ticket && m && ticket && (
                <div className="ticket-note" style={{ flexDirection: "column", alignItems: "flex-start", gap: 4, fontSize: 13, padding: "10px 0" }}>
                  <span>
                    Most you can lose: <strong>{usd(ticket.stake)}</strong>, your stake
                  </span>
                  <span>
                    Ends if {m.coin} reaches about{" "}
                    <strong className={ticket.fits ? undefined : "muted"}>
                      {ticket.fits ? usd(ticket.endsAt) : "—"}
                    </strong>{" "}
                    {form.long ? "or below" : "or above"}
                  </span>
                  <span>
                    Luminary fee: <strong>none</strong> (funding at HyperCore&apos;s hourly rate still applies)
                  </span>
                </div>
              )}
              {form.ticket && m && (
                <small className="muted">
                  A ticket is a {tLev}x {form.long ? "long" : "short"} with a fixed stake as its whole margin, placed as a
                  market order (0.5% through the mark) into call #{m.next?.id ?? "—"}. It fills at the call&apos;s price
                  even if it is the only order, and stays open until you close it or the price reaches where it ends.{" "}
                  {tickets.some((t) => t && !t.fits) &&
                    `Stakes ${m.coin}-PERP cannot take at this price (outside its order range at ${tLev}x) are greyed out.`}
                </small>
              )}
              {!form.ticket && range && m && (
                <small className={outside ? "verify-bad" : "muted"} style={{ display: "block" }}>
                  {range.max < range.min
                    ? `${m.coin}-PERP takes no order right now: its largest order is under 0.001 ${m.coin}.`
                    : `${m.coin}-PERP orders: ${usd(range.min)} to ${usd(range.max)} (0.001 to ${Number(m.maxQty) / 1e6} ${m.coin}) at ${limNow > 0 ? "your limit" : "the mark"}.`}
                </small>
              )}
              {!form.ticket && sizeNow > 0 && sizeNow < HEDGE_MIN_USD && (
                <small className="verify-bad" style={{ display: "block" }}>
                  Under {usd(HEDGE_MIN_USD)}: HyperCore takes no hedge this small, so if it is the only order in its call it
                  comes back unfilled (its margin returned). Make it {usd(HEDGE_MIN_USD)} or more to fill on its own.
                </small>
              )}
              {!form.ticket && (
              <small className="muted">
                Size in USD at the limit; margin = size / leverage (a short keeps 1% more, so it can fill a little
                above its limit). With no limit it is a market order, its limit 0.5% through the mark. A long fills
                only if the call&apos;s price is at or below its limit, a short at or above; otherwise its margin comes
                back. The order joins call #{m?.next?.id ?? "—"} and nobody sees it before the call. Until filled:
                this page places it again into each call until it fills, while it stays open.
              </small>
              )}
            </>
          )}
          {busy && (
            <p className="ticket-note">
              <Loader2 size={14} className="spin" /> {busy}
            </p>
          )}
          {error && <p className="ticket-note verify-bad">{error}</p>}
          {H && watching > 0 && (
            <p className="ticket-note">
              This page is watching {watching} {watching === 1 ? "stop, take-profit or limit order" : "stops, take-profits and limit orders"}. They
              run in this browser only, while this page is open: close it and nothing fires.
            </p>
          )}
        </div>
        {H && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Position</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Entry</TableHead>
                <TableHead>Margin</TableHead>
                <TableHead>Mark</TableHead>
                <TableHead>P&amp;L at the mark</TableHead>
                <TableHead>Liquidation</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {H.positions.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={8} className="muted">
                    No open positions
                    {H.perpOrders.some((o) => o.status === "resting")
                      ? ": an order is waiting for its call"
                      : ""}
                    .
                  </TableCell>
                </TableRow>
              ) : (
                H.positions.map((p) => {
                  const mk = markets?.find((x) => x.id === p.market);
                  const mark = markOf(mk);
                  const liq = liqLevel(p.long, p.qty, p.entryPx, p.margin, mk?.mmBps ?? 100n);
                  const pnl = mark && mk ? Number(pnlAt(p, BigInt(Math.round(mark * 1e6)), mk.paid)) / 1e6 : null;
                  const away = mark ? liqDistance(p.long, liq, mark) : null;
                  const dead = p.liquidated;
                  const open = adj?.key === String(p.commitment) ? adj : null;
                  const key = positionKey(p);
                  const exit = watch.exits[key];
                  const editing = ex?.key === key ? ex : null;
                  const funded = fund === String(p.commitment) ? fundingHistory(p, H.funding) : null;
                  const shown = details === String(p.commitment);
                  const delta = open ? (() => { try { return parseUnits(open.usd || "0", 6); } catch { return 0n; } })() : 0n;
                  const preview = (add: boolean) =>
                    usd(Number(liqLevel(p.long, p.qty, p.entryPx, add ? p.margin + delta : p.margin - delta, mk?.mmBps ?? 100n)) / 1e6);
                  return (
                    <Fragment key={String(p.commitment)}>
                    <TableRow id={`pos-${p.commitment}`}>
                      <TableCell>
                        <strong>
                          {mk?.coin ?? p.market}-PERP {p.long ? "long" : "short"}
                        </strong>
                      </TableCell>
                      <TableCell>{(Number(p.qty) / 1e6).toString()}</TableCell>
                      <TableCell>{usd(Number(p.entryPx) / 1e6)}</TableCell>
                      <TableCell>{usd(Number(p.margin) / 1e6)}</TableCell>
                      <TableCell>{mark ? usd(mark) : "—"}</TableCell>
                      <TableCell>
                        {dead ? (
                          <span className="verify-bad" style={{ fontWeight: 600 }}>
                            Liquidated at {usd(Number(dead.px) / 1e6)}
                          </span>
                        ) : pnl === null ? (
                          "—"
                        ) : (
                          <span className={pnl > 0 ? "v2-up" : pnl < 0 ? "verify-bad" : undefined} style={{ fontWeight: 600 }}>
                            {pnl > 0 ? "+" : pnl < 0 ? "−" : ""}
                            {usd(Math.abs(pnl))} ({pnl > 0 ? "+" : pnl < 0 ? "−" : ""}
                            {Math.abs((pnl / (Number(p.margin) / 1e6)) * 100).toFixed(1)}%)
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        {dead ? (
                          dead.payout > 0n ? (
                            `${usd(Number(dead.payout) / 1e6)} left to claim`
                          ) : (
                            <span className="muted">nothing left to claim</span>
                          )
                        ) : liq === 0n && p.long ? (
                          "never (fully covered)"
                        ) : (
                          usd(Number(liq) / 1e6)
                        )}
                        {!dead && away !== null && (
                          <span className={away < 0.05 ? "verify-bad" : "muted"}>
                            {" "}
                            · {away <= 0 ? "at it now" : `${(away * 100).toFixed(1)}% away`}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        {dead ? (
                          dead.payout > 0n && (
                            <Button variant="outline" disabled={!!busy || !p.inTree} onClick={() => void claim(p)}>
                              Claim
                            </Button>
                          )
                        ) : (
                          <span style={{ display: "inline-flex", gap: 8 }}>
                            <Button
                              variant="outline"
                              disabled={!!busy || !p.inTree}
                              onClick={() => setAdj(open ? null : { key: String(p.commitment), usd: "" })}
                            >
                              Margin
                            </Button>
                            <Button variant="outline" onClick={() => setDetails(shown ? null : String(p.commitment))}>
                              Details
                            </Button>
                            <Button variant="outline" onClick={() => setFund(funded ? null : String(p.commitment))}>
                              Funding
                            </Button>
                            <Button
                              variant="outline"
                              onClick={() =>
                                setEx(editing ? null : { key, stop: exit?.stop ? String(exit.stop) : "", take: exit?.take ? String(exit.take) : "" })
                              }
                            >
                              Exits
                            </Button>
                            <Button variant="outline" disabled={!!busy || !p.inTree} onClick={() => void close(p)}>
                              Close
                            </Button>
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                    {shown && !dead && (
                      <TableRow>
                        <TableCell colSpan={8} style={{ whiteSpace: "normal" }}>
                          <PositionDetails p={p} mk={mk} inRecent={!!p.opened && !!calls?.some((c) => c.id === p.opened!.call)} />
                        </TableCell>
                      </TableRow>
                    )}
                    {funded && !dead && (
                      <TableRow>
                        <TableCell colSpan={8} style={{ whiteSpace: "normal" }}>
                          <p className="ticket-note" style={{ marginTop: 0 }}>
                            Funding since it opened:{" "}
                            <strong className={funded.total > 0n ? "v2-up" : funded.total < 0n ? "verify-bad" : undefined}>
                              {funded.total > 0n ? "received " : funded.total < 0n ? "paid " : ""}
                              {usdFine(Math.abs(Number(funded.total)) / 1e6)}
                            </strong>{" "}
                            over {funded.rows.length} {funded.rows.length === 1 ? "hour" : "hours"} (counted in the P&amp;L above).
                          </p>
                          {funded.rows.length > 0 && (
                            <Table>
                              <TableHeader>
                                <TableRow>
                                  <TableHead>Hour</TableHead>
                                  <TableHead>Rate</TableHead>
                                  <TableHead>Price</TableHead>
                                  <TableHead>For this position</TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {funded.rows.slice(0, 24).map((r) => {
                                  const t = timeOf(r.block);
                                  const rate = Number(r.ratePpm) / 1e4;
                                  return (
                                    <TableRow key={r.block}>
                                      <TableCell>{t ? `${new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC` : `block ${r.block}`}</TableCell>
                                      <TableCell>
                                        {rate > 0 ? "+" : ""}
                                        {rate.toFixed(4)}% · {r.ratePpm > 0n ? "longs pay" : "shorts pay"}
                                      </TableCell>
                                      <TableCell>{usd(Number(r.px) / 1e6)}</TableCell>
                                      <TableCell className={r.amount > 0n ? "v2-up" : r.amount < 0n ? "verify-bad" : undefined}>
                                        {r.amount > 0n ? "+" : r.amount < 0n ? "−" : ""}
                                        {usdFine(Math.abs(Number(r.amount)) / 1e6)}
                                      </TableCell>
                                    </TableRow>
                                  );
                                })}
                              </TableBody>
                            </Table>
                          )}
                          <p className="ticket-note muted">
                            Each hour HyperCore&apos;s funding rate is accrued on chain at the reference price (public, the same for everyone in
                            the market); what it meant for this position is worked out in your browser at its size now, newest first
                            {funded.rows.length > 24 ? ", the last 24 hours shown" : ""}.
                          </p>
                        </TableCell>
                      </TableRow>
                    )}
                    {exit && !dead && !editing && (
                      <TableRow>
                        <TableCell colSpan={8} className="muted" style={{ whiteSpace: "normal" }}>
                          Watched in this browser:
                          {exit.stop ? ` stop ${usd(exit.stop)}` : ""}
                          {exit.stop && exit.take ? " ·" : ""}
                          {exit.take ? ` take-profit ${usd(exit.take)}` : ""}
                        </TableCell>
                      </TableRow>
                    )}
                    {editing && !dead && (
                      <TableRow>
                        <TableCell colSpan={8} style={{ whiteSpace: "normal" }}>
                          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                            <span className="muted">Stop, USD</span>
                            <Input
                              style={{ width: 120 }}
                              inputMode="decimal"
                              placeholder={p.long ? "below the mark" : "above the mark"}
                              value={editing.stop}
                              onChange={(e) => setEx({ ...editing, stop: e.target.value })}
                            />
                            <span className="muted">Take-profit, USD</span>
                            <Input
                              style={{ width: 120 }}
                              inputMode="decimal"
                              placeholder={p.long ? "above the mark" : "below the mark"}
                              value={editing.take}
                              onChange={(e) => setEx({ ...editing, take: e.target.value })}
                            />
                            <Button variant="outline" onClick={() => saveExit(p)}>
                              Save
                            </Button>
                          </div>
                          <p className="ticket-note muted">
                            When the mark reaches the stop or the take-profit, this page closes the whole position in the next call
                            (proven on this device, sent by the relayer). It fills at that call&apos;s price, which can be worse than
                            the level, and only while this page stays open in this browser: nothing is sent anywhere before. Leave
                            both empty and Save to remove them.
                          </p>
                        </TableCell>
                      </TableRow>
                    )}
                    {open && !dead && (
                      <TableRow>
                        <TableCell colSpan={8} style={{ whiteSpace: "normal" }}>
                          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                            <span className="muted">Margin, USD</span>
                            <Input
                              style={{ width: 120 }}
                              inputMode="decimal"
                              placeholder="5.00"
                              value={open.usd}
                              onChange={(e) => setAdj({ key: open.key, usd: e.target.value })}
                            />
                            <Button variant="outline" disabled={!!busy || delta <= 0n} onClick={() => void adjust(p, true)}>
                              Add
                            </Button>
                            <Button variant="outline" disabled={!!busy || delta <= 0n || delta >= p.margin} onClick={() => void adjust(p, false)}>
                              Take out
                            </Button>
                            {delta > 0n && (
                              <span className="muted">
                                Liquidation {preview(true)} if added
                                {delta < p.margin ? `, ${preview(false)} if taken out` : ""}
                              </span>
                            )}
                          </div>
                          <p className="ticket-note muted">
                            Added from one margin note of the same deposit. Taking out must leave the position within 2x at the reference
                            price and its liquidation two grid steps away. Proven on this device and sent by the relayer.
                          </p>
                        </TableCell>
                      </TableRow>
                    )}
                    </Fragment>
                  );
                })
              )}
            </TableBody>
          </Table>
        )}
        {H && H.perpOrders.some((o) => o.status === "resting" || o.status === "voided") && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Your order</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Call</TableHead>
                <TableHead>Status</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {H.perpOrders
                .filter((o) => o.status === "resting" || o.status === "voided")
                .map((o) => {
                  const mk = markets?.find((x) => x.id === o.market);
                  const how = o.call ? takeBack(o.call, nowSec) : null;
                  const at = o.call?.callTime ?? 0;
                  return (
                    <TableRow key={String(o.commitment)}>
                      <TableCell>
                        <strong>
                          {mk?.coin ?? o.market}-PERP {o.close ? "close " : ""}
                          {o.order.long ? "long" : "short"}
                        </strong>
                      </TableCell>
                      <TableCell>
                        {(Number(o.order.qty) / 1e6).toString()}
                        {!o.close && (
                          <span className="muted">
                            {" "}
                            · limit {usd(Number(o.order.limitUsd) / 1e6)}
                            {watch.keeps.some((k) => k.order === String(o.commitment)) ? ", until filled" : ""}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        #{o.id}
                        {at ? ` · ${new Date(at * 1000).toISOString().slice(11, 16)} UTC` : ""}
                      </TableCell>
                      <TableCell>
                        {o.status === "voided"
                          ? "Voided: nothing filled"
                          : how === "abandon"
                            ? "Not settled in time"
                            : o.call?.pinnedAt
                              ? "Being settled"
                              : nowSec < at
                                ? `Waiting, call in ${clock(at - nowSec)}`
                                : "Waiting for the call"}
                      </TableCell>
                      <TableCell>
                        {how && (
                          <Button variant="outline" disabled={!!busy} onClick={() => void takeBackOrder(o)}>
                            {how === "cancel" ? "Cancel" : "Take back"}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
            </TableBody>
          </Table>
        )}
        {H && H.perpHistory.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>History</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Entry</TableHead>
                <TableHead>Exit</TableHead>
                <TableHead>Margin</TableHead>
                <TableHead>Result</TableHead>
                <TableHead>How</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {H.perpHistory.map((h, i) => {
                const coin = markets?.find((x) => x.id === h.market)?.coin ?? `#${h.market}`;
                const pnl = Number(h.payout - h.margin) / 1e6;
                const sign = pnl > 0 ? "+" : pnl < 0 ? "−" : "";
                return (
                  <TableRow key={i}>
                    <TableCell>
                      <strong>
                        {coin}-PERP {h.long ? "long" : "short"}
                      </strong>
                    </TableCell>
                    <TableCell>{(Number(h.qty) / 1e6).toString()}</TableCell>
                    <TableCell>{usd(Number(h.entryPx) / 1e6)}</TableCell>
                    <TableCell>{usd(Number(h.exitPx) / 1e6)}</TableCell>
                    <TableCell>{usd(Number(h.margin) / 1e6)}</TableCell>
                    <TableCell>
                      <span className={pnl > 0 ? "v2-up" : pnl < 0 ? "verify-bad" : undefined} style={{ fontWeight: 600 }}>
                        {sign}
                        {usd(Math.abs(pnl))}
                        {h.margin > 0n ? ` (${sign}${Math.abs((pnl / (Number(h.margin) / 1e6)) * 100).toFixed(1)}%)` : ""}
                      </span>
                    </TableCell>
                    <TableCell className="muted">
                      {h.how === "closed"
                        ? `Closed in call #${h.call}${h.at ? ` · ${new Date(h.at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}`
                        : `Liquidated, ${usd(Number(h.payout) / 1e6)} claimed`}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </section>
    </>
  );
}

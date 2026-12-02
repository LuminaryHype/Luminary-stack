import { createFileRoute } from "@tanstack/react-router";
import { Interface, JsonRpcProvider, formatUnits, id, type Log } from "ethers";
import { useEffect, useState } from "react";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { CONFIG, DEPLOYMENT, QUOTE, addressUrl, teamWallets, txUrl } from "@/lib/luminary-config";

// Public metrics, read live in the browser from Elysium's public RPC: every number below comes from the eth_getLogs
// filters printed on the page, so anyone can re-run them against their own node. Nothing is estimated or cached.

const DAYS = 14;
const CHUNK = 2_000_000; // blocks per eth_getLogs call

const EVENTS = new Interface([
  "event Deposited(address indexed from, address indexed asset, uint256 amount, bytes32 commitment, uint256 label)",
  "event Transacted(bytes32 indexed nullifier0, bytes32 indexed nullifier1, address indexed asset, address to, uint256 released, address relayer, uint256 fee, bytes memo)",
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder)",
  "event AuctionSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, uint64 excluded, bytes notes)",
  "event AuctionVoided(uint256 indexed id)",
  "event Printed(uint256 indexed auctionId, address indexed asset, uint256 pStar, uint256 crossedQty, uint256 index)",
  "event BlockOpened(uint256 indexed id, address indexed asset, address quote, uint256 callTime)",
]);
const NAMES = ["Deposited", "Transacted", "OrderResting", "AuctionSettled", "AuctionVoided", "Printed", "BlockOpened"] as const;
type Name = (typeof NAMES)[number];
const SIGNATURES = Object.fromEntries(NAMES.map((n) => [n, EVENTS.getEvent(n)!.format("sighash")])) as Record<Name, string>;

interface Row {
  name: Name;
  args: Record<string, string>;
  tx: string;
  block: number;
  ts: number;
}

/** Symbol and decimals of a token address (the zero address is native HYPE). */
function token(address: string) {
  const a = address.toLowerCase();
  if (a === "0x0000000000000000000000000000000000000000") return { symbol: "HYPE", decimals: 18 };
  const symbol = Object.entries(DEPLOYMENT?.tokens ?? {}).find(([, t]) => t.toLowerCase() === a)?.[0] ?? address.slice(0, 10);
  const decimals = symbol === QUOTE.symbol ? QUOTE.decimals : ({ UBTC: 8, UETH: 18, USOL: 9, WHYPE: 18 } as Record<string, number>)[symbol] ?? 18;
  return { symbol, decimals };
}

async function load(): Promise<{ rows: Row[]; head: number }> {
  const d = DEPLOYMENT!;
  const rpc = new JsonRpcProvider(CONFIG.rpcUrl, Number(DEPLOYMENT!.chainId), { staticNetwork: true });
  const head = await rpc.getBlockNumber();
  const logs: Log[] = [];
  for (let from = d.deployBlock; from <= head; from += CHUNK) {
    logs.push(...(await rpc.getLogs({ address: [d.AuctionPool, d.PrintRegistry, d.RfqDesk], topics: [NAMES.map((n) => id(SIGNATURES[n]))], fromBlock: from, toBlock: Math.min(head, from + CHUNK - 1) })));
  }
  // ponytail: one getBlock per block that holds an event; batch or read a timestamp index once events number thousands
  const times = new Map<number, number>();
  for (const n of new Set(logs.map((l) => l.blockNumber))) times.set(n, (await rpc.getBlock(n))!.timestamp);
  const rows = logs.flatMap((log) => {
    const ev = EVENTS.parseLog(log);
    if (!ev) return [];
    const args = Object.fromEntries(ev.fragment.inputs.map((input, i) => [input.name, String(ev.args[i])]));
    return [{ name: ev.name as Name, args, tx: log.transactionHash, block: log.blockNumber, ts: times.get(log.blockNumber)! }];
  });
  return { rows, head };
}

const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function Stats() {
  const [data, setData] = useState<{ rows: Row[]; head: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!DEPLOYMENT) return setError("The pool is not deployed.");
    load().then(setData, (e) => setError(String(e?.message ?? e)));
  }, []);

  const d = DEPLOYMENT;
  const team = teamWallets(); // deployment roles plus the team's test wallets: shown, never counted as outside use
  const rows = data?.rows ?? [];
  const of = (n: Name) => rows.filter((r) => r.name === n);
  const deposits = of("Deposited");
  const depositors = [...new Set(deposits.map((r) => r.args.from!.toLowerCase()))];
  const outside = depositors.filter((a) => !team.has(a));
  const withdrawals = of("Transacted").filter((r) => BigInt(r.args.released!) > 0n && r.args.to !== "0x0000000000000000000000000000000000000000");
  const prints = of("Printed");
  // fairness watch: orders each settlement left out (AuctionSettled.excluded, one bit per slot)
  const bits = (x: string | undefined) => [...BigInt(x ?? 0).toString(2)].filter((b) => b === "1").length;
  const leftOut = new Map(of("AuctionSettled").map((r) => [r.args.id!, bits(r.args.excluded)]));
  const rested = new Set(of("OrderResting").map((r) => r.args.id));
  const voidedIds = of("AuctionVoided").map((r) => r.args.id!);
  const voidedEmpty = voidedIds.filter((id) => !rested.has(id)).length;
  const voidedWithOrders = voidedIds.length - voidedEmpty;
  const today = Math.floor(Date.now() / 86_400_000) * 86_400;
  const days = Array.from({ length: DAYS }, (_, i) => day(today - i * 86_400));
  const count = (list: Row[], dd: string) => list.filter((r) => day(r.ts) === dd).length;
  const totals: [string, number | string][] = [
    ["Depositors (distinct wallets)", depositors.length],
    ["of which outside the team", outside.length],
    ["Deposits", deposits.length],
    ["Orders placed", of("OrderResting").length],
    ["Auctions settled", of("AuctionSettled").length],
    ["Orders left out by settlements", [...leftOut.values()].reduce((a, b) => a + b, 0)],
    // AuctionVoided carries no reason: an auction that never held an order voids at its pin by design (nothing to clear)
    ["Auctions with no orders (voided by design)", voidedEmpty],
    ["Auctions voided with orders in them", voidedWithOrders],
    ["Prints", prints.length],
    ["RFQ blocks opened", of("BlockOpened").length],
    ["Withdrawals", withdrawals.length],
  ];

  return (
    <main className="landing editorial-page">
      <SiteHeader />
      <section className="section-wrap stats-page">
        <p className="eyebrow orange">PUBLIC METRICS / READ LIVE FROM ELYSIUM</p>
        <h1>What happened on chain.</h1>
        <p className="muted">
          Every number is counted in your browser from Elysium's public RPC ({CONFIG.rpcUrl}), blocks {d?.deployBlock ?? "—"} to {data?.head ?? "…"}. Team wallets
          (deployment roles and the team's test wallets) are listed and never counted as outside use. A day without events shows "none".
        </p>
        {error && <p role="alert">Could not read the chain: {error}</p>}
        {!data && !error && <p>Reading the chain…</p>}
        {data && (
          <>
            <h2>Totals</h2>
            <table className="stats-table">
              <tbody>
                {totals.map(([k, v]) => (
                  <tr key={k}>
                    <th scope="row">{k}</th>
                    <td>{v}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            <h2>Last {DAYS} days (UTC)</h2>
            <table className="stats-table">
              <thead>
                <tr>
                  <th>Day</th>
                  <th>Deposits</th>
                  <th>Orders</th>
                  <th>Settled</th>
                  <th>RFQ blocks</th>
                  <th>Withdrawals</th>
                </tr>
              </thead>
              <tbody>
                {days.map((dd) => {
                  const cells = [count(deposits, dd), count(of("OrderResting"), dd), count(of("AuctionSettled"), dd), count(of("BlockOpened"), dd), count(withdrawals, dd)];
                  return (
                    <tr key={dd}>
                      <th scope="row">{dd}</th>
                      {cells.every((c) => c === 0) ? <td colSpan={5}>none</td> : cells.map((c, i) => <td key={i}>{c}</td>)}
                    </tr>
                  );
                })}
              </tbody>
            </table>

            <h2>Deposits</h2>
            {deposits.length === 0 ? (
              <p>none</p>
            ) : (
              <table className="stats-table">
                <thead>
                  <tr>
                    <th>Time (UTC)</th>
                    <th>Wallet</th>
                    <th>Amount</th>
                    <th>Tx</th>
                  </tr>
                </thead>
                <tbody>
                  {deposits.map((r) => {
                    const t = token(r.args.asset!);
                    return (
                      <tr key={r.tx + r.args.commitment}>
                        <td>{new Date(r.ts * 1000).toISOString().slice(0, 16).replace("T", " ")}</td>
                        <td>
                          <a href={addressUrl(r.args.from!)}>{short(r.args.from!)}</a> {team.has(r.args.from!.toLowerCase()) ? "(team)" : "(outside)"}
                        </td>
                        <td>
                          {formatUnits(r.args.amount!, t.decimals)} {t.symbol}
                        </td>
                        <td>
                          <a href={txUrl(r.tx)}>{short(r.tx)}</a>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}

            <h2>Prints</h2>
            {prints.length === 0 ? (
              <p>none</p>
            ) : (
              <table className="stats-table">
                <thead>
                  <tr>
                    <th>Time (UTC)</th>
                    <th>Auction</th>
                    <th>Market</th>
                    <th>Clearing price (USD)</th>
                    <th>Volume</th>
                    <th>Left out</th>
                    <th>Tx</th>
                  </tr>
                </thead>
                <tbody>
                  {prints.map((r) => (
                    <tr key={r.tx + r.args.index}>
                      <td>{new Date(r.ts * 1000).toISOString().slice(0, 16).replace("T", " ")}</td>
                      <td>
                        <a href={`/auction/${r.args.auctionId}`}>#{r.args.auctionId}</a>
                      </td>
                      <td>{token(r.args.asset!).symbol}</td>
                      <td>{formatUnits(r.args.pStar!, 6)}</td>
                      <td>{formatUnits(r.args.crossedQty!, 6)}</td>
                      <td>{leftOut.get(r.args.auctionId!) ?? 0}</td>
                      <td>
                        <a href={txUrl(r.tx)}>{short(r.tx)}</a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}

        <h2>The filters</h2>
        <p className="muted">One eth_getLogs call per {CHUNK.toLocaleString("en")} blocks, from block {d?.deployBlock ?? "—"}:</p>
        <pre className="stats-filter">
          {JSON.stringify({ address: d ? [d.AuctionPool, d.PrintRegistry, d.RfqDesk] : [], topics: [NAMES.map((n) => id(SIGNATURES[n]))] }, null, 2)}
        </pre>
        <ul className="muted">
          {NAMES.map((n) => (
            <li key={n}>
              <code>{SIGNATURES[n]}</code> = <code>{id(SIGNATURES[n]).slice(0, 18)}…</code>
            </li>
          ))}
          <li>A withdrawal is a Transacted event that releases an amount to a non-zero address.</li>
          <li>
            Team wallets:{" "}
            {[...team].map((a) => (
              <a key={a} href={addressUrl(a)}>
                {short(a)}{" "}
              </a>
            ))}
          </li>
        </ul>
      </section>
      <SiteFooter />
    </main>
  );
}

export const Route = createFileRoute("/stats")({
  head: () => ({
    meta: [
      { title: "Public metrics — Luminary" },
      { name: "description", content: "Deposits, orders, prints, RFQ blocks and withdrawals, counted live from Elysium's chain logs." },
      { property: "og:title", content: "Public metrics — Luminary" },
    ],
  }),
  component: Stats,
});

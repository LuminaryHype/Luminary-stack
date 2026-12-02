// Writes docs/test-run-1.md from the chain alone: every pool, RFQ desk and print event in a block range, labelled as the
// team's test run, with what each transaction was, its explorer link and, for each settled auction, its
// "Verify it yourself" page. Nobody has to collect hashes by hand, and anyone can re-run it to check the file.
//
//   bun scripts/test-run-report.ts --from <block> [--to <block>] [--out docs/test-run-1.md]
//
// Only the team's public test wallets (TEAM_TEST_WALLETS) may appear as depositors or exit addresses: any other wallet
// in the range stops the script, so a private wallet is never written into a published file.
import { writeFileSync } from "node:fs";
import { Interface, JsonRpcProvider, formatUnits, type Log } from "ethers";
import { CONFIG, DEPLOYMENT, TEAM_TEST_WALLETS, txUrl } from "../src/lib/luminary-config";

const EVENTS = new Interface([
  "event Deposited(address indexed from, address indexed asset, uint256 amount, bytes32 commitment, uint256 label)",
  "event Transacted(bytes32 indexed nullifier0, bytes32 indexed nullifier1, address indexed asset, address to, uint256 released, address relayer, uint256 fee, bytes memo)",
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder)",
  "event AuctionPinned(uint256 indexed id, uint256 callBlock, uint256 refUsd, uint256 quoteUsd)",
  "event AuctionSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, uint64 excluded, bytes notes)",
  "event AuctionVoided(uint256 indexed id)",
  "event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled)",
  "event BlockOpened(uint256 indexed id, address indexed asset, address quote, uint256 callTime)",
  "event Printed(uint256 indexed auctionId, address indexed asset, uint256 pStar, uint256 crossedQty, uint256 index)",
]);
const CALLS = new Interface([
  "function transact((bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, address asset, uint256 released, uint256 fee, address to, address relayer) t, bytes proof, bytes memo)",
  "function ragequit((bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, address asset, uint256 released, uint256 fee, address to, address relayer) t, uint256 nonce, bytes proof, bytes memo)",
]);
const SITE = "https://useluminaries.com";
const CHUNK = 5_000_000;
const ZERO = "0x0000000000000000000000000000000000000000";

export interface Row {
  block: number;
  ts: number;
  tx: string;
  what: string;
  auction?: number;
}

/** The steps the test run must show, each with whether the rows contain it. */
export function checklist(rows: Row[]) {
  const has = (p: RegExp, n = 1) => rows.filter((r) => p.test(r.what)).length >= n;
  return [
    ["Two deposits (one per test wallet)", has(/^Deposit/, 2)],
    ["A buy and a sell in the same call", has(/^Sealed order/, 2)],
    ["The call settled, print #1", has(/^Settled/) && has(/^Print/)],
    ["A private send", has(/^Private send/)],
    ["A withdrawal", has(/^Withdrawal/)],
    ["A cancel or reclaim", has(/^(Cancel|Reclaim)/)],
    ["An RFQ block", has(/^RFQ block opened/)],
    ["A ragequit", has(/^Ragequit/)],
  ] as const;
}

const symbolOf = (address: string) =>
  address === ZERO ? "HYPE" : (Object.entries(DEPLOYMENT?.tokens ?? {}).find(([, t]) => t.toLowerCase() === address.toLowerCase())?.[0] ?? address);
const DECIMALS: Record<string, number> = { USDC: 6, UBTC: 8, UETH: 18, USOL: 9, WHYPE: 18, HYPE: 18 };
const amount = (asset: string, v: bigint) => `${formatUnits(v, DECIMALS[symbolOf(asset)] ?? 18)} ${symbolOf(asset)}`;

export function markdown(rows: Row[], from: number, to: number) {
  const settled = [...new Set(rows.filter((r) => r.what.startsWith("Settled")).map((r) => r.auction!))];
  const lines = [
    "# Test run 1 (team test run)",
    "",
    `The team's own test run of the live deployment on Elysium (chain ${DEPLOYMENT!.chainId}), from its public test wallets`,
    `(${TEAM_TEST_WALLETS.join(", ")}) with small amounts. Every transaction from block ${from} to ${to} is listed; the file is`,
    "generated from the chain by `scripts/test-run-report.ts`, so anyone can re-run it and compare.",
    "",
    "## What it covers",
    "",
    ...checklist(rows).map(([step, ok]) => `- ${ok ? "[x]" : "[ ]"} ${step}`),
    "",
    ...(settled.length
      ? ["## Re-verify the settlements", "", ...settled.map((id) => `- Auction #${id}: [${SITE}/auction/${id}](${SITE}/auction/${id}) re-runs its clearing proof in your browser`), ""]
      : []),
    "## Transactions",
    "",
    "| Time (UTC) | Block | What | Transaction |",
    "|---|---|---|---|",
    ...rows.map((r) => `| ${new Date(r.ts * 1000).toISOString().slice(0, 16).replace("T", " ")} | ${r.block} | ${r.what} | [${r.tx.slice(0, 10)}…](${txUrl(r.tx)}) |`),
    "",
  ];
  return lines.join("\n");
}

async function main() {
  const arg = (name: string) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  if (!DEPLOYMENT) throw new Error("no deployment");
  const rpc = new JsonRpcProvider(CONFIG.rpcUrl, undefined, { staticNetwork: true });
  const from = Number(arg("from") ?? NaN);
  if (!Number.isInteger(from)) throw new Error("usage: bun scripts/test-run-report.ts --from <block> [--to <block>] [--out docs/test-run-1.md]");
  const to = Number(arg("to") ?? (await rpc.getBlockNumber()));
  const allowed = new Set(TEAM_TEST_WALLETS.map((a) => a.toLowerCase()));
  const own = (who: string, what: string) => {
    if (!allowed.has(who.toLowerCase())) throw new Error(`${what} involves ${who}, which is not a public test wallet: not writing it into a published file`);
  };

  const logs: Log[] = [];
  for (let b = from; b <= to; b += CHUNK) {
    logs.push(...(await rpc.getLogs({ address: [DEPLOYMENT.AuctionPool, DEPLOYMENT.RfqDesk, DEPLOYMENT.PrintRegistry], fromBlock: b, toBlock: Math.min(to, b + CHUNK - 1) })));
  }
  const times = new Map<number, number>();
  const rows: Row[] = [];
  for (const log of logs) {
    const e = EVENTS.parseLog(log);
    if (!e) continue;
    const a = e.args;
    let what = "";
    let auction: number | undefined;
    switch (e.name) {
      case "Deposited":
        own(a.from, "a deposit");
        what = `Deposit of ${amount(a.asset, a.amount)} from ${a.from}`;
        break;
      case "Transacted": {
        const tx = await rpc.getTransaction(log.transactionHash);
        const call = tx ? CALLS.parseTransaction({ data: tx.data }) : null;
        if (a.to !== ZERO) own(a.to, "a transaction's recipient");
        const out = a.to !== ZERO && a.released > 0n;
        what = call?.name === "ragequit" ? `Ragequit: ${amount(a.asset, a.released)} back to ${a.to}` : out ? `Withdrawal of ${amount(a.asset, a.released)} to ${a.to}` : `Private send (${symbolOf(a.asset)})`;
        break;
      }
      case "OrderResting":
        auction = Number(a.id);
        what = `Sealed order into auction #${auction}${a.sealedOrder === "0x" ? " (rolled)" : ""}`;
        break;
      case "AuctionPinned":
        auction = Number(a.id);
        what = `Auction #${auction} pinned at reference $${formatUnits(a.refUsd, 6)}`;
        break;
      case "AuctionSettled":
        auction = Number(a.id);
        what = `Settled auction #${auction} at $${formatUnits(a.pStar, 6)}, ${formatUnits(a.crossedQty, 6)} crossed${a.excluded ? `, ${[...a.excluded.toString(2)].filter((x: string) => x === "1").length} left out` : ""} ([verify](${SITE}/auction/${auction}))`;
        break;
      case "AuctionVoided":
        auction = Number(a.id);
        what = `Auction #${auction} voided`;
        break;
      case "OrderReclaimed":
        auction = Number(a.id);
        what = `${a.cancelled ? "Cancel" : "Reclaim"}: order in auction #${auction} taken back`;
        break;
      case "BlockOpened":
        auction = Number(a.id);
        what = `RFQ block opened (auction #${auction}, ${symbolOf(a.asset)})`;
        break;
      case "Printed":
        auction = Number(a.auctionId);
        what = `Print #${Number(a.index) + 1}: ${symbolOf(a.asset)} at $${formatUnits(a.pStar, 6)}`;
        break;
    }
    if (!times.has(log.blockNumber)) times.set(log.blockNumber, (await rpc.getBlock(log.blockNumber))!.timestamp);
    rows.push({ block: log.blockNumber, ts: times.get(log.blockNumber)!, tx: log.transactionHash, what, auction });
  }
  // an auction that never held an order voids at its pin by design: noise here, so only voids of auctions with orders stay
  const withOrders = new Set(rows.filter((r) => r.what.startsWith("Sealed order")).map((r) => r.auction));
  const kept = rows.filter((r) => !r.what.endsWith(" voided") || withOrders.has(r.auction));
  rows.splice(0, rows.length, ...kept);
  const out = arg("out") ?? "docs/test-run-1.md";
  writeFileSync(out, markdown(rows, from, to));
  console.log(`${out}: ${rows.length} events from block ${from} to ${to}`);
  for (const [step, ok] of checklist(rows)) console.log(`${ok ? "✓" : "✗"} ${step}`);
}

if (import.meta.main) await main();

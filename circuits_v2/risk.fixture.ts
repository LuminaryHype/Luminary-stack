// bun circuits_v2/risk.fixture.ts
// Data for the V2 preview's liquidation and funding view (src/shielded/v2/risk-fixtures.json, private like all V2):
//  - tickets: the 51 tags the ticket test call settled (contracts/test/v2/fixtures/ticket.json) plus a demo book of 160
//    tickets opened around today's BTC price at 2x to 10x, each tag made by the circuit's own rule (liqBucket, tag);
//  - funding: the last 30 days of HyperCore's hourly BTC funding rates and hourly closes, from Hyperliquid's public info
//    API (no account, nothing sent but the coin and the time range), run later through TicketDesk.accrue's rule.
// Until the testnet run settles real ticket calls, the book is a test book; the funding is real.
import { readFileSync, writeFileSync } from "node:fs";
import { hex } from "../src/shielded/protocol";
import { tag } from "../src/shielded/v2/ticketClear";
import { liqBucket } from "../src/shielded/v2/tickets";

const API = "https://api.hyperliquid.xyz/info";
const STEP = 300_000_000n; // the ticket test market's grid: $300
const DAYS = 30;
const info = async <T,>(body: unknown) => {
  const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`Hyperliquid info ${r.status}`);
  return (await r.json()) as T;
};

const end = Date.now();
const start = end - DAYS * 86_400_000;
const rates: { time: number; fundingRate: string }[] = [];
for (let from = start; from < end; ) {
  const page = await info<{ time: number; fundingRate: string }[]>({ type: "fundingHistory", coin: "BTC", startTime: from, endTime: end });
  if (!page.length) break;
  rates.push(...page);
  from = page.at(-1)!.time + 1;
  if (page.length < 500) break;
}
const candles = await info<{ t: number; c: string }[]>({ type: "candleSnapshot", req: { coin: "BTC", interval: "1h", startTime: start - 3_600_000, endTime: end } });
const hourOf = (t: number) => Math.floor(t / 3_600_000);
const close = new Map(candles.map((c) => [hourOf(c.t), Number(c.c)]));
const funding = rates
  .map((r) => ({ time: r.time, rate: Number(r.fundingRate), px: Math.round((close.get(hourOf(r.time)) ?? close.get(hourOf(r.time) - 1) ?? NaN) * 1e6) }))
  .filter((h) => Number.isFinite(h.px) && h.px > 0);
if (funding.length < DAYS * 20) throw new Error(`only ${funding.length} funding hours`);
const refPx = BigInt(Math.round(Number(candles.at(-1)!.c) * 1e6));

// the test call's tags (opened at $60,000), and a demo book around today's price
const fx = JSON.parse(readFileSync("contracts/test/v2/fixtures/ticket.json", "utf8"));
const tags: bigint[] = fx.shards.flatMap((s: { newTags: string[] }) => s.newTags.map(BigInt)).filter((t: bigint) => t !== 0n);
const LEVERAGE = [2n, 3n, 4n, 5n, 7n, 10n];
for (let i = 0; i < 160; i++) {
  const long = i % 2 === 0;
  const entry = (refPx * (10_000n + BigInt((i % 21) - 10) * 15n)) / 10_000n; // within ±1.5% of today
  const qty = 50_000n + BigInt((i * 7919) % 450_000); // 0.05 to 0.5 BTC
  const lev = LEVERAGE[Math.floor(i / 2) % LEVERAGE.length]!; // both sides at every leverage
  const margin = (qty * entry) / 1_000_000n / lev;
  tags.push(tag(long, liqBucket(long, qty, entry, margin, STEP)));
}
writeFileSync(
  "src/shielded/v2/risk-fixtures.json",
  JSON.stringify({ market: "BTC", step: Number(STEP), refPx: Number(refPx), tags: tags.map((t) => hex(t)), testTags: fx.shards.flatMap((s: { newTags: string[] }) => s.newTags).filter((t: string) => BigInt(t) !== 0n).length, funding, fetchedAt: new Date(end).toISOString() }) + "\n",
);
console.log(`risk.fixture: ${tags.length} ticket tags, ${funding.length} funding hours, BTC $${Number(refPx) / 1e6}`);

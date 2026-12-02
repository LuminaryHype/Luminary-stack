// bun src/shielded/v2/square.sim.ts [cacheDir]
// The Square Note simulation v2.md section 10 asks for before Square parameters are fixed: replay 5-minute prices of BTC,
// ETH (Binance, two years) and HYPE (Bybit, since its listing there) through SquareVault's rules and report what the
// Reserve would have had to cover.
// Model (per asset, per window): the vault is short `units` notes worth units · p² / p0 · normFactor and holds a long
// perp hedge re-targeted to 2 · value / p. It pays trading costs on every re-hedge and the perp's funding on the hedge,
// and earns the notes' funding (normFactor decaying at the mark premium over the funding period). The Reserve covers the
// running loss; the result is the worst running loss as a share of the notes' value at the start of the window.
// Prices: 5-minute closes. Market data is cached in `cacheDir` (default: ~/.cache/luminary-square-sim, owner-only),
// never in the repository; a cached file that is not a list of positive prices is refused.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CACHE = process.argv[2] ?? join(homedir(), ".cache", "luminary-square-sim");
mkdirSync(CACHE, { recursive: true, mode: 0o700 });
function cached(file: string): number[] | null {
  if (!existsSync(file)) return null;
  const data: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(data) || data.length < 1000 || !data.every((x) => typeof x === "number" && Number.isFinite(x) && x > 0)) {
    throw new Error(`${file} is not a cached price series: delete it and run again`);
  }
  return data as number[];
}
const FIVE_MIN = 300_000;
const now = Date.now();
const TWO_YEARS = 2 * 365 * 24 * 3600_000;

async function binance(symbol: string): Promise<number[]> {
  const file = join(CACHE, `${symbol}-binance-5m.json`);
  const hit = cached(file);
  if (hit) return hit;
  const out: number[] = [];
  for (let t = now - TWO_YEARS; t < now; ) {
    const r = (await (await fetch(`https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=5m&limit=1000&startTime=${t}`)).json()) as [number, string, string, string, string][];
    if (!r.length) break;
    for (const k of r) out.push(Number(k[4]));
    t = r.at(-1)![0] + FIVE_MIN;
  }
  writeFileSync(file, JSON.stringify(out), { mode: 0o600 });
  return out;
}

async function bybit(symbol: string): Promise<number[]> {
  const file = join(CACHE, `${symbol}-bybit-5m.json`);
  const hit = cached(file);
  if (hit) return hit;
  const rows = new Map<number, number>();
  for (let t = now - TWO_YEARS; t < now; t += 1000 * FIVE_MIN) {
    const r = (await (await fetch(`https://api.bybit.com/v5/market/kline?category=spot&symbol=${symbol}&interval=5&limit=1000&start=${t}&end=${t + 1000 * FIVE_MIN - 1}`)).json()) as {
      result: { list: string[][] };
    };
    for (const k of r.result?.list ?? []) rows.set(Number(k[0]), Number(k[4]));
  }
  const out = [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
  writeFileSync(file, JSON.stringify(out), { mode: 0o600 });
  return out;
}

interface Settings {
  rehedge: "every call" | "2% moves";
  premium: number; // the notes' mark over the index (holders pay the vault)
  perpFundingApr: number; // what the long hedge pays
  costBps: number; // taker fee and slippage per re-hedge, on the traded notional
}
const PERIOD_STEPS = (17.5 * 24 * 3600_000) / FIVE_MIN; // funding period, in 5-minute steps

/** Worst running loss (fraction of the starting value) of one window of prices. */
function window(prices: number[], s: Settings) {
  const p0 = prices[0]!;
  const units = 1 / p0; // value at the start: 1 (so results are fractions of it)
  let nf = 1;
  const decay = Math.log(1 / (1 + s.premium)) / PERIOD_STEPS; // ln(index / mark) · dt / period, per step
  const value = (p: number) => (units * p * p) / p0 * nf;
  let hedge = (2 * value(p0)) / p0;
  let lastHedgePx = p0;
  let pnl = -hedge * p0 * (s.costBps / 10_000);
  let worst = Math.min(0, pnl);
  const fundingPerStep = s.perpFundingApr / (365 * 24 * 12);
  for (let i = 1; i < prices.length; i++) {
    const [a, b] = [prices[i - 1]!, prices[i]!];
    const before = value(a);
    nf *= Math.exp(decay);
    pnl += before - value(b); // the vault is short the notes
    pnl += hedge * (b - a); // the long hedge
    pnl -= hedge * a * fundingPerStep;
    if (s.rehedge === "every call" || Math.abs(b - lastHedgePx) / lastHedgePx >= 0.02) {
      const target = (2 * value(b)) / b;
      pnl -= Math.abs(target - hedge) * b * (s.costBps / 10_000);
      hedge = target;
      lastHedgePx = b;
    }
    if (pnl < worst) worst = pnl;
  }
  return { worst, end: pnl };
}

const assets: [string, number[]][] = [
  ["BTC", await binance("BTCUSDT")],
  ["ETH", await binance("ETHUSDT")],
  ["HYPE", await bybit("HYPEUSDT")],
];
const MONTH = (30 * 24 * 3600_000) / FIVE_MIN;
const grid: Settings[] = [];
for (const rehedge of ["every call", "2% moves"] as const)
  for (const premium of [0, 0.01, 0.03]) for (const perpFundingApr of [0.11]) grid.push({ rehedge, premium, perpFundingApr, costBps: 4.5 });
grid.push({ rehedge: "every call", premium: 0.01, perpFundingApr: 0.25, costBps: 4.5 });

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
console.log(`| Asset (5-min closes, from) | Re-hedge | Mark premium | Hedge funding | Worst 30 days | Full period: worst | Full period: end |`);
console.log(`| --- | --- | --- | --- | ---: | ---: | ---: |`);
for (const [name, prices] of assets) {
  const days = Math.round((prices.length * FIVE_MIN) / 86_400_000);
  for (const s of grid) {
    let worstMonth = 0;
    for (let start = 0; start + MONTH < prices.length; start += MONTH / 4) {
      worstMonth = Math.min(worstMonth, window(prices.slice(start, start + MONTH), s).worst);
    }
    const all = window(prices, s);
    console.log(
      `| ${name} (${prices.length.toLocaleString("en")}, ${days} days) | ${s.rehedge} | ${pct(s.premium)} | ${pct(s.perpFundingApr)} a year | ${pct(worstMonth)} | ${pct(all.worst)} | ${pct(all.end)} |`,
    );
  }
}
console.log("\nShares of the notes' value at the start of the window; a negative share is what the Reserve covers. Scale by the open-interest cap: at a $1M cap, -4.0% is $40,000.");

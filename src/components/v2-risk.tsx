// Liquidation and funding view for the V2 preview (local dev only, never built for production and never published):
// the public book of Capped Ticket liquidation buckets (counts per side and bucket, from settled calls' tags; never a
// size), what a price move would liquidate, and 30 days of HyperCore's real BTC funding run through TicketDesk's rule.
import { useEffect, useMemo, useState } from "react";
import { type FundingHour, fundingIndexes, liquidationMap } from "@/shielded/v2/risk";

type Data = { market: string; step: number; refPx: number; tags: string[]; testTags: number; funding: { time: number; rate: number; px: number }[]; fetchedAt: string };
const load = () => import("@/shielded/v2/risk-fixtures.json").then((m) => m.default as unknown as Data);
const usd = (micro: number, d = 0) => `$${(micro / 1e6).toLocaleString("en", { maximumFractionDigits: d, minimumFractionDigits: d })}`;
const CSS =
  ".risk{border:1px solid #ffffff1c;padding:16px 18px;display:grid;gap:14px;background:#0c1115}.risk svg{width:100%;height:auto;display:block}.risk-row{display:flex;flex-wrap:wrap;gap:14px;align-items:center;font:11px monospace;color:#8fa3af}.risk-row b{color:#e8f1f5;font-weight:400}.risk-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.risk-stats>div{border:1px solid #ffffff14;padding:8px 10px}.risk-stats b{display:block;font-size:18px;font-weight:500}.risk-stats small{font:10.5px monospace;color:#8fa3af;letter-spacing:.06em}.risk input[type=range]{width:min(420px,100%)}";

function LiquidationMap({ d }: { d: Data }) {
  const [move, setMove] = useState(0); // percent
  const px = Math.round(d.refPx * (1 + move / 100));
  const tags = useMemo(() => d.tags.map(BigInt), [d]);
  const now = useMemo(() => liquidationMap(tags, BigInt(d.step), BigInt(d.refPx)), [tags, d]);
  const map = useMemo(() => liquidationMap(tags, BigInt(d.step), BigInt(px)), [tags, d, px]);
  const W = 680;
  const H = 230;
  const pad = { l: 34, r: 12, t: 14, b: 34 };
  const lo = Math.min(...now.map((b) => b.edge), d.refPx * 0.7);
  const hi = Math.max(...now.map((b) => b.edge), d.refPx * 1.3);
  const max = Math.max(...now.map((b) => b.tickets));
  const x = (p: number) => pad.l + ((p - lo) / (hi - lo)) * (W - pad.l - pad.r);
  const y = (n: number) => H - pad.b - (n / max) * (H - pad.t - pad.b);
  const bw = Math.max(3, ((W - pad.l - pad.r) * d.step) / (hi - lo) - 1);
  const hit = map.filter((b) => b.liquidated);
  const ticks = [0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3].map((f) => d.refPx * f);
  return (
    <>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Tickets per liquidation bucket">
        <line x1={pad.l} x2={W - pad.r} y1={y(0)} y2={y(0)} stroke="#ffffff22" />
        {map.map((b) => (
          <rect
            key={`${b.long}${b.bucket}`}
            x={x(b.edge) - bw / 2}
            y={y(b.tickets)}
            width={bw}
            height={y(0) - y(b.tickets)}
            fill={b.long ? "#5fd39a" : "#ff8a70"}
            opacity={b.liquidated ? 1 : 0.45}
            stroke={b.liquidated ? "#ffffff" : "none"}
            strokeWidth="1"
          >
            <title>{`${b.long ? "longs" : "shorts"} liquidated at ${usd(b.edge)}: ${b.tickets} ticket${b.tickets === 1 ? "" : "s"}`}</title>
          </rect>
        ))}
        <line x1={x(px)} x2={x(px)} y1={pad.t} y2={H - pad.b} stroke="#ff4c21" strokeDasharray="4 3" strokeWidth="1.6" />
        <text x={x(px) + 6} y={pad.t + 10} fontSize="11" fill="#ff4c21" fontFamily="monospace">
          {d.market} {usd(px)}
        </text>
        {ticks.map((t) => (
          <text key={t} x={x(t)} y={H - 12} textAnchor="middle" fontSize="10" fill="#8fa3af" fontFamily="monospace">
            {usd(t / 1000)}k
          </text>
        ))}
        <text x={pad.l - 6} y={y(max) + 4} textAnchor="end" fontSize="10" fill="#8fa3af" fontFamily="monospace">
          {max}
        </text>
      </svg>
      <div className="risk-row">
        <span>
          <b style={{ color: "#5fd39a" }}>■</b> longs, liquidated if the price falls to the bar
        </span>
        <span>
          <b style={{ color: "#ff8a70" }}>■</b> shorts, if it rises to it
        </span>
        <span>height: how many tickets (never their size)</span>
      </div>
      <div className="risk-row">
        <span>
          If {d.market} moves <b>{move > 0 ? "+" : ""}
          {move}%</b> to <b>{usd(px)}</b>:
        </span>
        <input type="range" min={-30} max={30} step={1} value={move} onChange={(e) => setMove(Number(e.target.value))} aria-label="price move" />
        <span>
          <b>{hit.length}</b> bucket{hit.length === 1 ? "" : "s"}, <b>{hit.reduce((t, b) => t + b.tickets, 0)}</b> tickets liquidated (
          {hit.filter((b) => b.long).length} long, {hit.filter((b) => !b.long).length} short)
        </span>
      </div>
    </>
  );
}

function Funding({ d }: { d: Data }) {
  const f: FundingHour[] = useMemo(() => fundingIndexes(d.funding), [d]);
  const W = 680;
  const H = 230;
  const pad = { l: 44, r: 12, t: 12, b: 26 };
  const maxRate = Math.max(...f.map((h) => Math.abs(h.ratePpm)), 1);
  const maxPaid = Math.max(f.at(-1)!.paidLong, f.at(-1)!.paidShort, 1);
  const x = (i: number) => pad.l + (i * (W - pad.l - pad.r)) / (f.length - 1);
  const mid = (H - pad.b + pad.t) / 2;
  const yr = (r: number) => mid - (r / maxRate) * (mid - pad.t) * 0.9;
  const yp = (p: number) => H - pad.b - (p / maxPaid) * (H - pad.t - pad.b);
  const line = (k: "paidLong" | "paidShort") => f.map((h, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${yp(h[k]).toFixed(1)}`).join(" ");
  const last = f.at(-1)!;
  const avgPx = f.reduce((t, h) => t + h.px, 0) / f.length;
  const longsPaying = f.filter((h) => h.ratePpm > 0).length;
  return (
    <>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Hourly funding and what each side paid">
        <line x1={pad.l} x2={W - pad.r} y1={mid} y2={mid} stroke="#ffffff18" />
        {f.map((h, i) =>
          h.ratePpm ? <line key={i} x1={x(i)} x2={x(i)} y1={mid} y2={yr(h.ratePpm)} stroke={h.ratePpm > 0 ? "#5fd39a" : "#ff8a70"} strokeOpacity="0.35" /> : null,
        )}
        <path d={line("paidLong")} fill="none" stroke="#5fd39a" strokeWidth="2.4" />
        <path d={line("paidShort")} fill="none" stroke="#ff8a70" strokeWidth="2.4" />
        <text x={pad.l - 6} y={yp(maxPaid) + 4} textAnchor="end" fontSize="10" fill="#8fa3af" fontFamily="monospace">
          {usd(maxPaid)}
        </text>
        <text x={pad.l} y={H - 6} fontSize="10" fill="#8fa3af" fontFamily="monospace">
          {new Date(f[0]!.time).toISOString().slice(0, 10)}
        </text>
        <text x={W - pad.r} y={H - 6} textAnchor="end" fontSize="10" fill="#8fa3af" fontFamily="monospace">
          {new Date(last.time).toISOString().slice(0, 10)}
        </text>
      </svg>
      <div className="risk-row">
        <span>
          <b style={{ color: "#5fd39a" }}>━</b> paid by a 1-{d.market} long
        </span>
        <span>
          <b style={{ color: "#ff8a70" }}>━</b> paid by a 1-{d.market} short
        </span>
        <span>faint bars: each hour's rate (up: longs pay, down: shorts pay)</span>
      </div>
      <div className="risk-stats">
        <div>
          <b>{usd(last.paidLong, 2)}</b>
          <small>A 1-{d.market} LONG PAID ({((last.paidLong / avgPx) * 100).toFixed(2)}%)</small>
        </div>
        <div>
          <b>{usd(last.paidShort, 2)}</b>
          <small>A 1-{d.market} SHORT PAID ({((last.paidShort / avgPx) * 100).toFixed(2)}%)</small>
        </div>
        <div>
          <b>
            {longsPaying} / {f.length}
          </b>
          <small>HOURS LONGS PAID</small>
        </div>
        <div>
          <b>{f.filter((h) => h.capped).length}</b>
          <small>HOURS OVER THE 4% CAP</small>
        </div>
      </div>
    </>
  );
}

export function RiskView() {
  const [d, setD] = useState<Data | null>(null);
  useEffect(() => {
    void load().then(setD);
  }, []);
  if (!d) return <p className="muted">Loading…</p>;
  const map = liquidationMap(d.tags.map(BigInt), BigInt(d.step), BigInt(d.refPx));
  return (
    <div className="risk">
      <style>{CSS}</style>
      <p className="eyebrow orange">LIQUIDATION MAP / CAPPED TICKETS · {d.market}</p>
      <div className="risk-stats">
        <div>
          <b>{d.tags.length}</b>
          <small>OPEN TICKETS</small>
        </div>
        <div>
          <b>{map.length}</b>
          <small>PUBLIC BUCKETS</small>
        </div>
        <div>
          <b>{usd(d.step)}</b>
          <small>BUCKET GRID</small>
        </div>
        <div>
          <b>0</b>
          <small>SIZES SHOWN</small>
        </div>
      </div>
      <LiquidationMap d={d} />
      <p className="muted">
        Public, from each settled call: a ticket's side and liquidation bucket. Hidden in the note: its size, margin, entry and owner. Anyone can liquidate a
        bucket the moment the reference reaches it; nobody can tell how much sits in it. This book is the ticket test call's {d.testTags} tickets plus a demo
        book opened around today's price, until testnet calls settle real ones.
      </p>
      <p className="eyebrow orange">FUNDING / LAST 30 DAYS · REAL HYPERCORE RATES</p>
      <Funding d={d} />
      <p className="muted">
        HyperCore's hourly {d.market} funding (fetched {d.fetchedAt.slice(0, 10)}), run through TicketDesk's rule: whole millionths an hour, the paying
        side's index grows by rate × price, an hour over 4% refused. Square funds differently, through its normalization factor and the marks its calls
        record: it joins this view with the testnet's first Square calls.
      </p>
    </div>
  );
}

// Liquidation guard for the V2 preview (local dev only, never built for production and never published): the demo
// account's Capped Tickets and perps against live HyperCore prices (Hyperliquid's public mid prices: the only thing
// fetched), how far each is from liquidation, its value and P&L now, and a local alert when one gets close. Positions
// stay on the device; a slider shows what a move would do.
import { useEffect, useMemo, useState } from "react";
import { type Position, type Status, guard } from "@/shielded/v2/guard";
import { liqBucket } from "@/shielded/v2/tickets";

const STEP: Record<string, bigint> = { BTC: 300_000_000n, HYPE: 300_000n }; // $300 and $0.30 grids
const open = (name: string, coin: "BTC" | "HYPE", long: boolean, qty: number, entry: number, lev: number) => {
  const q = BigInt(Math.round(qty * 1e6));
  const e = BigInt(Math.round(entry * 1e6));
  const margin = (q * e) / 1_000_000n / BigInt(lev);
  return { coin, p: { name, long, qty: q, entryPx: e, margin, paid0: [0n, 0n] as [bigint, bigint], bucket: liqBucket(long, q, e, margin, STEP[coin]!), step: STEP[coin]! } satisfies Position };
};
// the demo account's open positions (in the app: the opening terms its own notes hold)
const BOOK = [open("BTC long", "BTC", true, 0.1, 60_200, 5), open("BTC short", "BTC", false, 0.05, 57_900, 3), open("HYPE long", "HYPE", true, 40, 63.4, 10)];
const COLOR: Record<Status, string> = { safe: "#5fd39a", watch: "#ffb27a", danger: "#ff6b57", liquidated: "#8fa3af" };
const usd = (micro: bigint | number, d = 2) => `$${(Number(micro) / 1e6).toLocaleString("en", { minimumFractionDigits: d, maximumFractionDigits: d })}`;

export function LiquidationGuard() {
  const [mids, setMids] = useState<Record<string, number> | null>(null);
  const [move, setMove] = useState(0);
  const [warn, setWarn] = useState(10);
  const [alerts, setAlerts] = useState(false);
  const [notified, setNotified] = useState<Record<string, Status>>({});
  useEffect(() => {
    let live = true;
    const tick = async () => {
      try {
        const r = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "allMids" }) });
        const m = (await r.json()) as Record<string, string>;
        if (live) setMids({ BTC: Number(m.BTC), HYPE: Number(m.HYPE) });
      } catch {}
    };
    void tick();
    const t = setInterval(() => void tick(), 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);

  const rows = useMemo(
    () =>
      mids
        ? BOOK.map(({ coin, p }) => {
            const px = BigInt(Math.round(mids[coin]! * (1 + move / 100) * 1e6));
            return { coin, p, px, g: guard(p, { px, paid: [0n, 0n], warnBps: BigInt(warn * 100) }) };
          })
        : [],
    [mids, move, warn],
  );

  // a local alert when a position gets worse (nothing is sent anywhere: the browser shows it)
  useEffect(() => {
    if (!alerts || !rows.length || move !== 0) return;
    const rank: Record<Status, number> = { safe: 0, watch: 1, danger: 2, liquidated: 3 };
    for (const r of rows) {
      const was = notified[r.p.name] ?? "safe";
      if (rank[r.g.status] > rank[was]) {
        if (typeof Notification !== "undefined" && Notification.permission === "granted") {
          new Notification(`${r.p.name}: ${r.g.status}`, { body: `${((r.g.room ?? 0) * 100).toFixed(1)}% from liquidation at ${usd(r.g.edge, 0)}` });
        }
        setNotified((n) => ({ ...n, [r.p.name]: r.g.status }));
      }
    }
  }, [rows, alerts, move, notified]);

  if (!mids) return <p className="muted">Reading HyperCore prices…</p>;
  return (
    <div className="verify-list">
      <div className="verify-row">
        <strong>Your leveraged positions</strong>
        <small className="muted">
          Prices live from HyperCore (BTC {usd(mids.BTC! * 1e6)}, HYPE {usd(mids.HYPE! * 1e6)}), every 15 s. Your positions never leave this device.
        </small>
        <table className="stats-table" style={{ marginTop: 6 }}>
          <thead>
            <tr>
              <th>Position</th>
              <th>Entry</th>
              <th>Price</th>
              <th>Liquidated at</th>
              <th>Room</th>
              <th>Value · P&amp;L</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ p, px, g }) => (
              <tr key={p.name}>
                <td>
                  {p.name} {Math.round(g.leverage)}x
                </td>
                <td>{usd(p.entryPx)}</td>
                <td>{usd(px)}</td>
                <td>{usd(g.edge, p.step >= 1_000_000n ? 0 : 2)}</td>
                <td>
                  <div style={{ width: 90, height: 6, background: "#ffffff14", display: "inline-block", verticalAlign: "middle", marginRight: 6 }}>
                    <div style={{ width: `${Math.max(0, Math.min(1, (g.room ?? 1) / 0.3)) * 100}%`, height: 6, background: COLOR[g.status] }} />
                  </div>
                  {g.room === null ? "never" : g.status === "liquidated" ? "reached" : `${(g.room * 100).toFixed(1)}%`}
                </td>
                <td>
                  {usd(g.value)} · <span style={{ color: g.pnl >= 0n ? "#5fd39a" : "#ff6b57" }}>{g.pnl >= 0n ? "+" : "−"}{usd(g.pnl < 0n ? -g.pnl : g.pnl)}</span>
                </td>
                <td style={{ color: COLOR[g.status], textTransform: "uppercase", fontFamily: "monospace", fontSize: 12 }}>{g.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <span style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", fontSize: 13 }}>
          <label>
            What if prices move <b>{move > 0 ? "+" : ""}
            {move}%</b>{" "}
            <input type="range" min={-30} max={30} value={move} onChange={(e) => setMove(Number(e.target.value))} aria-label="price move" />
          </label>
          <label>
            Watch below <input type="number" min={2} max={30} value={warn} onChange={(e) => setWarn(Number(e.target.value) || 10)} style={{ width: 52 }} aria-label="warn at" />% of room
          </label>
          <button
            type="button"
            className="exit-link"
            onClick={async () => {
              if (typeof Notification !== "undefined" && Notification.permission !== "granted") await Notification.requestPermission();
              setAlerts((a) => !a);
            }}
          >
            {alerts ? "Alerts on (this browser)" : "Alert me when one gets close"}
          </button>
        </span>
        <small className="muted">
          A ticket is liquidated when the price reaches its bucket's edge, fixed when it opened; value and P&L use the circuit's own rule, with funding.
          Alerts are the browser's own: no account, no server, no position sent anywhere.
        </small>
      </div>
    </div>
  );
}

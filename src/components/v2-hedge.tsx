// The hedge desk, in public: V2's leveraged products hedge their net on HyperCore through one contract, CoreDesk on
// HyperEVM, which owns its HyperCore account. This panel reads that account from HyperCore (margin, positions) and every
// hedge order from the contract (size, limit, fill, status), then checks that the position the desk has confirmed is
// the position HyperCore reports. Public data only, read in the browser; nothing goes through Luminary's server.
import { ShieldCheck } from "lucide-react";
import { Contract, JsonRpcProvider } from "ethers";
import { useEffect, useState } from "react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export const CORE_DESK = "0x6824eBebbda9218cF560e9baa9796e21a7d3d177"; // HyperEVM mainnet (999), deployed 3 Dec 2026
const INFO = "https://api.hyperliquid.xyz/info";
const DESK = [
  "function intentCount() view returns (uint256)",
  "function intents(uint256) view returns (tuple(uint64 callId, uint32 market, uint32 perp, uint8 szDecimals, uint8 status, int64 size, uint64 limitPx, int64 startSzi, uint64 openedAt, int64 filled, uint64 avgPx))",
  "function expectedSzi(uint32) view returns (int64)",
  "function openIntentOf(uint32) view returns (uint256)",
];
const REGISTRY = [
  "function marketIds() view returns (uint32[])",
  "function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))",
];
const REGISTRY_999 = "0x36712BB0b206a73531825b2389d5502d22e7E77A";
const STATUS = ["—", "In flight", "Filled", "Not filled"];
const RECENT = 20;

interface Order {
  id: number;
  perp: number;
  coin: string;
  size: number;
  limit: number;
  filled: number;
  avg: number;
  status: number;
  at: number;
}
interface Check {
  coin: string;
  confirmed: number;
  core: number;
  inFlight: boolean;
}
interface Desk {
  value: number;
  notional: number;
  spot: number;
  positions: { coin: string; size: number; entry: number; pnl: number }[];
  orders: Order[];
  checks: Check[];
}

const info = async (body: object) =>
  (
    await fetch(INFO, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  ).json();
const usd = (v: number) =>
  `$${v.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function load(): Promise<Desk> {
  const rpc = new JsonRpcProvider("https://rpc.hyperliquid.xyz/evm", 999, {
    staticNetwork: true,
    batchMaxCount: 8,
  });
  const desk = new Contract(CORE_DESK, DESK, rpc);
  const registry = new Contract(REGISTRY_999, REGISTRY, rpc);
  const [meta, perp, spot] = await Promise.all([
    info({ type: "meta" }),
    info({ type: "clearinghouseState", user: CORE_DESK }),
    info({ type: "spotClearinghouseState", user: CORE_DESK }),
  ]);
  const coin = (i: number) => (meta.universe[i]?.name as string) ?? `#${i}`;
  const count = Number(await desk.getFunction("intentCount")());
  const ids = Array.from({ length: Math.min(RECENT, count) }, (_, i) => count - 1 - i);
  const orders: Order[] = (await Promise.all(ids.map((id) => desk.getFunction("intents")(id)))).map(
    (t, k) => ({
      id: ids[k]!,
      perp: Number(t.perp),
      coin: coin(Number(t.perp)),
      size: Number(t.size) / 1e6,
      limit: Number(t.limitPx) / 1e6,
      filled: Number(t.filled) / 1e6,
      avg: Number(t.avgPx) / 1e6,
      status: Number(t.status),
      at: Number(t.openedAt),
    }),
  );
  // what is checked, independent of the orders shown: every leveraged market's perp (from the registry), every perp in
  // the recent orders and every perp HyperCore reports a position in. The desk's confirmed position (raw,
  // 10^-szDecimals) against HyperCore's; a position in a coin that cannot be resolved counts as a mismatch.
  const held = new Map<string, number>(
    (perp.assetPositions ?? []).map((a: { position: { coin: string; szi: string } }) => [
      a.position.coin,
      Number(a.position.szi),
    ]),
  );
  const perps = new Set<number>(orders.map((o) => o.perp));
  const ids_ = (await registry.getFunction("marketIds")()) as bigint[];
  for (const m of await Promise.all(ids_.map((id) => registry.getFunction("market")(id))))
    if ([1, 2, 3].includes(Number(m.kind))) perps.add(Number(m.coreIndex)); // Perp, Ticket, Square
  const unknown: Check[] = [];
  for (const [name, szi] of held) {
    const i = meta.universe.findIndex((u: { name: string }) => u.name === name);
    if (i < 0) unknown.push({ coin: name, confirmed: NaN, core: szi, inFlight: false });
    else perps.add(i);
  }
  const checks: Check[] = await Promise.all(
    [...perps]
      .filter((i) => i >= 0)
      .map(async (i) => {
        const dec = meta.universe[i].szDecimals as number;
        const [exp, open] = await Promise.all([
          desk.getFunction("expectedSzi")(i),
          desk.getFunction("openIntentOf")(i),
        ]);
        return {
          coin: coin(i),
          confirmed: Number(exp) / 10 ** dec,
          core: held.get(coin(i)) ?? 0,
          inFlight: Number(open) !== 0,
        };
      }),
  );
  return {
    value: Number(perp.marginSummary.accountValue),
    notional: Number(perp.marginSummary.totalNtlPos),
    spot: Number(spot.balances?.find((b: { coin: string }) => b.coin === "USDC")?.total ?? 0),
    positions: (perp.assetPositions ?? []).map(
      (a: { position: { coin: string; szi: string; entryPx: string; unrealizedPnl: string } }) => ({
        coin: a.position.coin,
        size: Number(a.position.szi),
        entry: Number(a.position.entryPx),
        pnl: Number(a.position.unrealizedPnl),
      }),
    ),
    orders,
    checks: [...checks, ...unknown],
  };
}

export function HedgeDesk() {
  const [desk, setDesk] = useState<Desk | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const tick = () =>
      load().then(
        (d) => live && (setDesk(d), setFailed(false)),
        () => live && setFailed(true),
      );
    void tick();
    const t = setInterval(tick, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  // equal (NaN, an unresolved coin, never is); a difference while that perp has an order in flight is shown as
  // pending, not as a pass
  const same = (c: Check) => Math.abs(c.confirmed - c.core) < 1e-9;
  const off = desk?.checks.filter((c) => !same(c)) ?? [];
  const state = !desk
    ? "bad"
    : off.length === 0
      ? "ok"
      : off.every((c) => c.inFlight)
        ? "pending"
        : "bad";

  return (
    <section className="panel v2-board">
      <div className="panel-title">
        <div>
          <ShieldCheck size={17} />
          <h2>Hedge desk</h2>
        </div>
        <span className="tiny-label">PUBLIC · HYPERCORE</span>
      </div>
      {!desk ? (
        <p className="ticket-note" style={{ padding: "0 22px 18px" }}>
          {failed
            ? "Could not read the desk right now; retrying."
            : "Reading the desk from HyperCore and HyperEVM…"}
        </p>
      ) : (
        <>
          <div
            className="ticket-note"
            style={{ padding: "0 22px 14px", display: "flex", flexWrap: "wrap", gap: "8px 26px" }}
          >
            <span>
              Margin <strong>{usd(desk.value)}</strong>
            </span>
            <span>
              Open positions <strong>{usd(desk.notional)}</strong>
            </span>
            <span>
              Leverage{" "}
              <strong>
                {desk.value > 0 ? `${(desk.notional / desk.value).toFixed(2)}x` : "—"}
              </strong>
            </span>
            <span>
              Spot USDC <strong>{usd(desk.spot)}</strong>
            </span>
            <span className={state === "bad" ? "verify-bad" : ""}>
              {state === "ok"
                ? "✓ Every position matches what the desk confirmed"
                : state === "pending"
                  ? "… An order is in flight: its fill is not confirmed yet"
                  : "✗ HyperCore differs from the desk's confirmed position"}
            </span>
          </div>
          {desk.checks.length > 0 && (
            <p className="ticket-note" style={{ padding: "0 22px 14px" }}>
              {desk.checks.map((c) => (
                <span key={c.coin} style={{ marginRight: 22 }}>
                  {c.coin}: confirmed {c.confirmed}, HyperCore {c.core}
                  {same(c) ? " ✓" : c.inFlight ? " (an order in flight)" : " ✗"}
                </span>
              ))}
            </p>
          )}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>Market</TableHead>
                <TableHead>Side and size</TableHead>
                <TableHead>Limit</TableHead>
                <TableHead>Fill</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {desk.orders.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="muted">
                    No hedge orders yet.
                  </TableCell>
                </TableRow>
              ) : (
                desk.orders.map((o) => (
                  <TableRow key={o.id}>
                    <TableCell>
                      <strong>#{o.id}</strong>
                      <small>
                        {new Date(o.at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC
                      </small>
                    </TableCell>
                    <TableCell>{o.coin}-PERP</TableCell>
                    <TableCell>
                      {o.size > 0 ? "Buy" : "Sell"} {Math.abs(o.size)}
                    </TableCell>
                    <TableCell>{usd(o.limit)}</TableCell>
                    <TableCell>
                      {o.status === 2 ? `${Math.abs(o.filled)} at ${usd(o.avg)}` : "—"}
                    </TableCell>
                    <TableCell>{STATUS[o.status]}</TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
          {desk.positions.length > 0 && (
            <p className="ticket-note" style={{ padding: "12px 22px 0" }}>
              {desk.positions.map((p) => (
                <span key={p.coin} style={{ marginRight: 22 }}>
                  {p.coin}: {p.size} at {usd(p.entry)}, unrealized {usd(p.pnl)}
                </span>
              ))}
            </p>
          )}
        </>
      )}
      <p className="ticket-note" style={{ padding: "12px 22px 18px" }}>
        <span>
          V2's leveraged products hedge their net on HyperCore through one contract,{" "}
          <a href={`https://hyperevmscan.io/address/${CORE_DESK}`} target="_blank" rel="noreferrer">
            CoreDesk
          </a>
          , which owns the account read here. Every order is immediate-or-cancel within 0.3% of
          HyperCore's oracle price, and the desk accepts a fill only after reading its own position
          back. Orders so far are test hedges before perps launch.
        </span>
      </p>
    </section>
  );
}

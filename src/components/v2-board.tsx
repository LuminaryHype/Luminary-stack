// V2's live call board: for each spot market, the Chainlink reference price, the next call's countdown, how many sealed
// orders wait in it (the pool's public count, never who or what), and the last clearing price. Public data only: shown
// before any wallet connects. Calls and prices read from Elysium; clearing prices from the server's index of the pool.
import { Activity, Clock } from "lucide-react";
import { Contract, Interface, JsonRpcProvider } from "ethers";
import { useEffect, useState } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CONFIG } from "@/lib/luminary-config";
import V2 from "../../contracts/deployments/99901-v2.json";

const POOL = [
  "function callCount() view returns (uint256)",
  "function calls(uint256) view returns (tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint64 refUsd, uint64 quoteUsd, uint16 bandBps, uint16 feeBps, uint16 live, uint16 maxOrders, bool settled, bool voided, address asset, address quote))",
];
const REGISTRY = ["function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))"];
const FEED = ["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)"];
const SETTLED = new Interface(["event CallSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, uint256 excluded, bytes notes)"]);
const SYMBOLS: Record<number, string> = { 1: "UBTC", 2: "UETH", 3: "USOL", 4: "WHYPE" };
const RECENT = 64; // calls read each refresh (four markets an hour: the last sixteen hours)

interface Row {
  id: number;
  symbol: string;
  reference: number | null;
  next: { id: number; callTime: number; waiting: number } | null;
  last: { price: number; at: number } | null;
}

const usd = (v: number) => `$${v.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: v < 10 ? 4 : 2 })}`;
const countdown = (s: number) => (s <= 0 ? "closing…" : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);
const ago = (s: number) => (s < 3600 ? `${Math.max(1, Math.round(s / 60))} min ago` : s < 86_400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86_400)} d ago`);

async function load(): Promise<Row[]> {
  const rpc = new JsonRpcProvider(CONFIG.rpcUrl, 99901, { staticNetwork: true, batchMaxCount: 8 });
  const pool = new Contract(V2.PoolV2, POOL, rpc);
  const registry = new Contract(V2.MarketRegistry, REGISTRY, rpc);
  const now = Math.floor(Date.now() / 1000);
  const count = Number(await pool.getFunction("callCount")());
  const ids = Array.from({ length: Math.min(RECENT, count) }, (_, i) => count - 1 - i);
  // one unanswered read (the public RPC drops some under a burst) skips that call instead of failing the board
  const read = async (id: number) => {
    try {
      return [id, await pool.getFunction("calls")(id)] as const;
    } catch {
      return null;
    }
  };
  const calls = new Map((await Promise.all(ids.map(read))).filter((x) => x !== null));

  // clearing prices from the index (a settled call's pStar, micro-USD); a call that crossed nothing has none
  const lastPrice = new Map<number, { price: number; at: number }>();
  try {
    let after = 0;
    for (;;) {
      const r = (await (await fetch(`/api/v2/logs?after=${after}`)).json()) as { data: { logs: { id: number; topics: string[]; data: string }[] } };
      const logs = r.data.logs;
      for (const l of logs) {
        if (l.topics[0] !== SETTLED.getEvent("CallSettled")!.topicHash) continue;
        const e = SETTLED.parseLog(l)!;
        const id = Number(e.args.id);
        const c = calls.get(id) ?? (await read(id))?.[1];
        if (!c) continue;
        if (BigInt(e.args.crossedQty) === 0n) continue;
        const market = Number(c.market);
        const at = Number(c.pinnedAt);
        if ((lastPrice.get(market)?.at ?? 0) <= at) lastPrice.set(market, { price: Number(e.args.pStar) / 1e6, at });
      }
      if (logs.length < 2_000) break;
      after = logs.at(-1)!.id;
    }
  } catch {
    // the board still shows calls and references without the index
  }

  return Promise.all(
    [1, 2, 3, 4].map(async (id) => {
      const m = await registry.getFunction("market")(id);
      let reference: number | null = null;
      for (let attempt = 0; attempt < 2 && reference === null; attempt++) {
        try {
          reference = Number((await new Contract(m.feed, FEED, rpc).getFunction("latestRoundData")())[1]) / 1e8;
        } catch {} // a dropped answer: one retry, then shown as "—"
      }
      const collecting = [...calls.entries()]
        .filter(([, c]) => Number(c.market) === id && c.pinnedAt === 0n && !c.voided && Number(c.callTime) > now)
        .sort((a, b) => Number(a[1].callTime) - Number(b[1].callTime))[0];
      return {
        id,
        symbol: SYMBOLS[id] ?? `market ${id}`,
        reference,
        next: collecting ? { id: collecting[0], callTime: Number(collecting[1].callTime), waiting: Number(collecting[1].live) } : null,
        last: lastPrice.get(id) ?? null,
      };
    }),
  );
}

export function CallBoard() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    let live = true;
    const refresh = () =>
      load()
        .then((r) => live && (setRows(r), setFailed(false)))
        .catch((e) => {
          console.error("call board:", e);
          if (live) setFailed(true);
        });
    void refresh();
    const data = setInterval(refresh, 20_000);
    const clock = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1_000);
    return () => {
      live = false;
      clearInterval(data);
      clearInterval(clock);
    };
  }, []);

  return (
    <section className="panel v2-board">
      <div className="panel-title">
        <div>
          <Activity size={17} />
          <h2>Live calls</h2>
        </div>
        <span className="tiny-label">PUBLIC · EVERY HOUR</span>
      </div>
      {!rows ? (
        <p className="ticket-note" style={{ padding: "0 22px 18px" }}>
          {failed ? "Could not read the calls right now; retrying." : "Reading the calls from Elysium…"}
        </p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Market</TableHead>
              <TableHead>Reference</TableHead>
              <TableHead>Next call</TableHead>
              <TableHead>Sealed orders</TableHead>
              <TableHead>Last clearing price</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell>
                  <strong>{r.symbol} / USDC</strong>
                </TableCell>
                <TableCell>{r.reference ? usd(r.reference) : "—"}</TableCell>
                <TableCell>
                  {r.next ? (
                    <span className="v2-countdown">
                      <Clock size={12} /> {countdown(r.next.callTime - now)}
                      <small>
                        call #{r.next.id} · {new Date(r.next.callTime * 1000).toISOString().slice(11, 16)} UTC
                      </small>
                    </span>
                  ) : (
                    "opening soon"
                  )}
                </TableCell>
                <TableCell>{r.next ? <strong>{r.next.waiting}</strong> : "—"}</TableCell>
                <TableCell>
                  {r.last ? (
                    <>
                      <strong>{usd(r.last.price)}</strong>
                      <small>{ago(now - r.last.at)}</small>
                    </>
                  ) : (
                    <span className="muted">no trade yet</span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <p className="ticket-note" style={{ padding: "12px 22px 18px" }}>
        Each call clears every crossing order at one price within 5% of the reference, and needs at least two orders. Order counts are public; who
        placed them, their side, size and price stay sealed.
      </p>
    </section>
  );
}

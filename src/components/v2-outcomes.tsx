// V2 Private Outcomes: sealed YES / NO orders on HIP-4 outcome markets (HyperCore's prediction markets), cleared in calls
// on HyperEVM's OutcomeDesk. Not live: on the site this page says so unless VITE_OUTCOMES_LIVE is "true" and the desk is
// deployed; on the dev server it runs against the local chain (contracts/deployments/31337-v2.json; scripts/
// outcomes-local.ts lists a test market and gives the dev wallet margin). An account unlocks with one signature (V1's)
// and buys with its perps margin (margin notes on the HyperEVM pool, added on /v2/perps). An order is sealed and proven on
// this device, side and direction hidden, and fills in the next call at one price for everyone; the desk quotes every call
// that holds an order, so a lone order fills too. Shares stay private notes until sold into a later call or claimed once
// the market resolves. On HyperEVM every transaction goes through Luminary's relayer.
import { Loader2, LockKeyhole, Vote } from "lucide-react";
import { Contract, HDNodeWallet, Interface, JsonRpcProvider, Mnemonic } from "ethers";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { proveIn } from "@/components/v2-app";
import { KEY_MESSAGE, keysFromSignature } from "@/shielded/crypto";
import { ready } from "@/shielded/protocol";
import { type OutcomeHolding, type OutcomeOrderLive, V2LiveAccount } from "@/shielded/v2/account";
import { HYPEREVM, getLogsPaced, rpcFor } from "@/shielded/v2/hyperevm";
import { NOTE_KIND } from "@/shielded/v2/notes";

const LIVE = import.meta.env.VITE_OUTCOMES_LIVE?.trim() === "true";
const MARGIN = BigInt(NOTE_KIND.Margin);
const ANVIL = "test test test test test test test test test test test junk";
const deployments = import.meta.glob("../../contracts/deployments/31337-v2{,-operator}.json", {
  eager: true,
  import: "default",
}) as Record<string, Record<string, string> | undefined>;
const local = deployments["../../contracts/deployments/31337-v2.json"];
const localOp = deployments["../../contracts/deployments/31337-v2-operator.json"];
const NET =
  import.meta.env.DEV && local?.OutcomeDesk
    ? {
        local: true,
        chainId: 31337,
        rpc: "http://127.0.0.1:8545",
        pool: local.PoolV2H!,
        desk: local.OutcomeDesk,
        usdc: local.usdc!,
        operator: localOp?.["viewPub"] ?? "",
        operatorPq: localOp?.["pqPub"],
        fromBlock: 0,
      }
    : {
        local: false,
        chainId: HYPEREVM.chainId,
        rpc: HYPEREVM.rpcUrl,
        pool: HYPEREVM.PoolV2H,
        desk: HYPEREVM.OutcomeDesk, // empty until deployed
        usdc: HYPEREVM.usdc,
        operator: HYPEREVM.operatorViewPub, // the perps keeper's keys run the outcome calls too
        operatorPq: HYPEREVM.operatorPqPub as string | undefined,
        fromBlock: HYPEREVM.deployBlock,
      };
const DESK = new Interface([
  "event OutcomeSet(uint32 indexed market, uint32 outcome, uint64 shareWei, uint16 settleFeeBps)",
  "event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime)",
  "function calls(uint256) view returns (tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint16 feeBps, uint16 live, bool settled, bool voided))",
  "function resolutions(uint32) view returns (tuple(uint64 proposedAt, uint32 fraction, bool resolved, uint128[2] pay))",
  "function minAmount(uint256) view returns (uint128)",
]);
const TOPICS = [DESK.getEvent("OutcomeSet")!.topicHash, DESK.getEvent("CallScheduled")!.topicHash];
const BPS = 10_000n;
const ONE = 1_000_000n; // micro-USD: a share pays at most $1
const STAKES = [10, 25, 50];
const SIDES = ["YES", "NO"] as const;

interface Market {
  id: number;
  outcome: number;
  question: string;
  yes: { bid: number; ask: number } | null; // HyperCore's YES book, dollars (none on the local chain)
  next: { id: number; at: number; feeBps: bigint } | null; // the next call still taking orders
  resolved: { pay: [bigint, bigint] } | null;
  proposed: number | null; // when a result was proposed (unresolved)
}

const usd = (v: number) => `$${v.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const cents = (micro: bigint) => `${(Number(micro) / 1e4).toFixed(1)}¢`;
const info = async (body: object) =>
  (await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
const sideAsk = (m: Market, side: 0 | 1) => (!m.yes ? null : side === 0 ? m.yes.ask : 1 - m.yes.bid);
const sideBid = (m: Market, side: 0 | 1) => (!m.yes ? null : side === 0 ? m.yes.bid : 1 - m.yes.ask);
/** HyperCore's templated question in words: "template:binaryPrice" with "perp:xyz:SKHX|threshold:937.61|time:20261208-0630"
 *  reads "SKHX above $937.61 at 06:30 UTC, 8 Dec?"; an unknown template shows as it comes. */
const questionOf = (name: string, description: string) => {
  const f = Object.fromEntries(description.split("|").map((kv) => [kv.slice(0, kv.indexOf(":")), kv.slice(kv.indexOf(":") + 1)]));
  const t = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(f.time ?? "");
  const when = t ? new Date(Date.UTC(+t[1]!, +t[2]! - 1, +t[3]!, +t[4]!, +t[5]!)) : null;
  const at = when ? `${when.toISOString().slice(11, 16)} UTC, ${when.toLocaleDateString("en", { day: "numeric", month: "short", timeZone: "UTC" })}` : "";
  const coin = (f.perp ?? "").split(":").pop();
  if (name === "template:binaryPrice" && coin && f.threshold && at) return `${coin} above $${f.threshold} at ${at}?`;
  if (name === "template:priceTouch" && coin && f.target && at) return `${coin} touches $${f.target} before ${at}?`;
  return description || name;
};
const inMin = (t: number) => {
  const s = t - Math.floor(Date.now() / 1000);
  return s <= 0 ? "now" : s < 3600 ? `in ${Math.ceil(s / 60)} min` : `in ${(s / 3600).toFixed(1)} h`;
};

async function loadMarkets(): Promise<Market[]> {
  const rpc = rpcFor(NET.rpc);
  const desk = new Contract(NET.desk, DESK, rpc);
  const head = await rpc.getBlockNumber();
  const logs = [];
  // ponytail: reads the desk's logs from its deploy block each time; keep a cursor if the desk's history grows long
  for (let from = NET.fromBlock; from <= head; from += 10_000)
    logs.push(...(await getLogsPaced(rpc, { address: NET.desk, topics: [TOPICS], fromBlock: from, toBlock: Math.min(head, from + 9_999) })));
  const outcomes = new Map<number, number>();
  const calls = new Map<number, { id: number; at: number }[]>();
  for (const l of logs) {
    const e = DESK.parseLog(l);
    if (e?.name === "OutcomeSet") outcomes.set(Number(e.args.market), Number(e.args.outcome));
    else if (e?.name === "CallScheduled") {
      const m = Number(e.args.market);
      calls.set(m, [...(calls.get(m) ?? []), { id: Number(e.args.id), at: Number(e.args.callTime) }]);
    }
  }
  const meta = NET.local
    ? null
    : ((await info({ type: "outcomeMeta" })) as { outcomes: { outcome: number; name: string; description: string }[] }).outcomes;
  const now = Math.floor(Date.now() / 1000);
  const chainNow = NET.local ? Number((await rpc.send("eth_getBlockByNumber", ["latest", false])).timestamp) : now;
  return Promise.all(
    [...outcomes].map(async ([id, outcome]) => {
      const r = await desk.getFunction("resolutions")(id);
      let next: Market["next"] = null;
      for (const c of (calls.get(id) ?? []).filter((c) => c.at > chainNow).sort((a, b) => a.at - b.at)) {
        const s = await desk.getFunction("calls")(c.id);
        if (!s.voided && !s.settled && Number(s.pinnedAt) === 0) {
          next = { id: c.id, at: now + (c.at - chainNow), feeBps: BigInt(s.feeBps) };
          break;
        }
      }
      const q = meta?.find((o) => o.outcome === outcome);
      let yes: Market["yes"] = null;
      if (!NET.local) {
        const book = (await info({ type: "l2Book", coin: `#${outcome * 10}` })) as { levels?: { px: string }[][] };
        const [bid, ask] = [Number(book.levels?.[0]?.[0]?.px), Number(book.levels?.[1]?.[0]?.px)];
        if (bid > 0 && ask > 0) yes = { bid, ask };
      }
      return {
        id,
        outcome,
        question: q ? questionOf(q.name, q.description) : NET.local ? `Local test market ${id} (outcome ${outcome})` : `Outcome ${outcome}`,
        yes,
        next,
        resolved: r.resolved ? { pay: [BigInt(r.pay[0]), BigInt(r.pay[1])] as [bigint, bigint] } : null,
        proposed: !r.resolved && Number(r.proposedAt) > 0 ? Number(r.proposedAt) : null,
      };
    }),
  ).then((ms) => ms.sort((a, b) => b.id - a.id));
}

export default function V2Outcomes() {
  return (
    <main className="landing editorial-page">
      <SiteHeader active="outcomes" />
      <section className="section-wrap stats-page">
        <p className="eyebrow orange">LUMINARY V2 · PRIVATE OUTCOMES ON HYPEREVM</p>
        <h1>Take a side without showing which.</h1>
        <p className="muted">
          YES and NO shares of HyperCore's outcome markets (HIP-4). Your order is sealed and proven on your device: which
          side, and whether you buy or sell, stay hidden. Every order in a call fills at one price, and Luminary quotes
          each call that holds an order, so yours fills even when it is the only one. Each share pays $1 if its side
          wins, as HyperCore settles the market. What Luminary does on HyperCore (complete sets split and merged) is
          public: an order alone in its call shows there as its size.
        </p>
        {(!LIVE || !NET.desk) && !NET.local ? (
          <section className="panel v2-board">
            <p className="ticket-note" style={{ padding: "18px 22px" }}>
              Private outcomes are not open yet. They are being tested on HyperEVM mainnet; this page opens when they
              launch.
            </p>
          </section>
        ) : (
          <OutcomesApp />
        )}
      </section>
      <SiteFooter />
    </main>
  );
}

function OutcomesApp() {
  const [markets, setMarkets] = useState<Market[] | null>(null);
  const [H, setH] = useState<V2LiveAccount | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const [form, setForm] = useState({ market: 0, side: 0 as 0 | 1, stake: 10, limit: "" });
  const [sellAt, setSellAt] = useState<Record<string, string>>({});

  useEffect(() => {
    let live = true;
    const t = () =>
      loadMarkets()
        .then((ms) => live && setMarkets(ms))
        .catch((e) => (console.error("outcome markets", e), live && setMarkets((m) => m ?? [])));
    t();
    const i = setInterval(t, 30_000);
    return () => ((live = false), clearInterval(i));
  }, []);

  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(String((e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message ?? e).slice(0, 300));
    }
    setBusy(null);
  };

  const refresh = useCallback(async () => {
    if (H) await (await H.sync()).syncOutcomes(NET.desk, NET.fromBlock);
    setMarkets(await loadMarkets());
    setTick((x) => x + 1);
  }, [H]);

  const unlock = () =>
    run("Unlocking: one signature, then reading the pool", async () => {
      await ready();
      let wallet: string;
      let sign: (m: string) => Promise<string>;
      let send: (to: string, data: string) => Promise<string>;
      if (NET.local) {
        const w = HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase(ANVIL), "m/44'/60'/0'/0/3").connect(
          new JsonRpcProvider(NET.rpc, undefined, { staticNetwork: true }),
        );
        wallet = w.address;
        sign = (m) => w.signMessage(m);
        send = async (to, data) => {
          const r = await (await w.sendTransaction({ to, data })).wait();
          if (r?.status !== 1) throw new Error("reverted");
          return r.hash;
        };
      } else {
        // the wallet only signs the unlock message: every transaction here goes through the relayer
        const { injectedWallet } = await import("@/lib/luminary-client");
        const { BrowserProvider } = await import("ethers");
        const eth = injectedWallet();
        if (!eth) throw new Error("No wallet found in this browser");
        await eth.request({ method: "eth_requestAccounts" });
        const signer = await new BrowserProvider(eth as never).getSigner();
        wallet = await signer.getAddress();
        sign = (m) => signer.signMessage(m);
        send = async (to, data) => {
          const r = (await (
            await fetch("/api/v2/relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data, to, net: "hyperevm" }) })
          ).json()) as { ok: boolean; data?: { tx: string }; error?: string };
          if (!r.ok || !r.data) throw new Error(r.error ?? "the relayer did not answer");
          return r.data.tx;
        };
      }
      const h = new V2LiveAccount(keysFromSignature(await sign(KEY_MESSAGE)), wallet, {
        prove: proveIn,
        operatorViewPub: NET.operator,
        operatorPqPub: NET.operatorPq,
        rpcUrl: NET.rpc,
        chainId: NET.chainId,
        pool: NET.pool,
        fromBlock: NET.fromBlock,
        send,
      });
      setH(await (await h.sync()).syncOutcomes(NET.desk, NET.fromBlock));
    });

  const open = markets?.filter((m) => !m.resolved) ?? [];
  const m = open.find((x) => x.id === form.market) ?? open[0];
  const ask = m ? sideAsk(m, form.side) : null;
  const limitTxt = form.limit || (ask !== null ? Math.min(0.99, ask).toFixed(2) : "");
  const lim = BigInt(Math.round(Number(limitTxt) * 1e6) || 0);
  // the most shares the stake buys at the limit, fee included (as outcome_order checks: lock >= value + fee, fee rounded up)
  const sharesFor = (stake: number, fee: bigint) => {
    if (lim <= 0n || lim >= ONE) return 0n;
    const lock = BigInt(stake) * ONE;
    let q = (lock * BPS) / (lim * (BPS + fee));
    while (q > 0n && q * lim + (q * lim * fee + BPS - 1n) / BPS > lock) q--;
    return q;
  };
  const qty = m?.next ? sharesFor(form.stake, m.next.feeBps) : 0n;
  const margin = H?.balance(BigInt(NET.usdc), MARGIN);
  const byId = new Map((markets ?? []).map((x) => [x.id, x]));
  // a resolved market stays listed only while this account holds shares in it to claim
  const shown = (markets ?? []).filter((x) => !x.resolved || H?.holdings.some((h) => h.market === x.id));

  const buy = () =>
    run("Sealing and proving your order", async () => {
      if (!H || !m?.next) throw new Error("no call is taking orders for this market");
      if (qty === 0n) throw new Error("set a max price between $0.01 and $0.99");
      await H.placeOutcome(NET.desk, m.next.id, { side: form.side, buy: true, qty, limitUsd: lim, lock: BigInt(form.stake) * ONE });
      await refresh();
    });
  const sell = (h: OutcomeHolding, limitUsd: bigint) =>
    run("Sealing and proving your sell", async () => {
      const mk = byId.get(h.market);
      if (!H || !mk?.next) throw new Error("no call is taking orders for this market yet");
      if (limitUsd <= 0n || limitUsd >= ONE) throw new Error("set a min price between $0.01 and $0.99");
      await H.placeOutcome(NET.desk, mk.next.id, { side: h.side, buy: false, qty: h.shares, limitUsd });
      await refresh();
    });
  const takeBack = (o: OutcomeOrderLive) =>
    run("Taking your order back", async () => {
      await H!.takeBackOutcome(NET.desk, o);
      await refresh();
    });
  const claim = (h: OutcomeHolding) =>
    run("Claiming", async () => {
      await H!.claimOutcome(NET.desk, h);
      await refresh();
    });

  return (
    <>
      <section className="panel v2-board">
        <div className="panel-title">
          <div>
            <Vote size={17} />
            <h2>Markets</h2>
          </div>
          <span className="tiny-label">HIP-4</span>
        </div>
        <div style={{ padding: "0 22px 18px", display: "grid", gap: 10 }}>
          {markets === null ? (
            <p className="muted">
              <Loader2 size={14} className="animate-spin" style={{ display: "inline" }} /> Reading the desk…
            </p>
          ) : shown.length === 0 ? (
            <p className="muted">No outcome market is open.</p>
          ) : (
            shown.map((x) => (
              <button
                key={x.id}
                type="button"
                className="ticket-note"
                disabled={!!x.resolved}
                onClick={() => setForm((f) => ({ ...f, market: x.id, limit: "" }))}
                style={{
                  textAlign: "left",
                  display: "block",
                  width: "100%",
                  padding: "10px 14px",
                  borderRadius: 8,
                  border: `1px solid ${m?.id === x.id ? "var(--orange, #ff8a3d)" : "#ffffff22"}`,
                  background: "transparent",
                }}
              >
                <strong>{x.question}</strong>
                <br />
                <span className="muted">
                  {x.resolved
                    ? `Resolved: YES pays ${cents(x.resolved.pay[0])}, NO ${cents(x.resolved.pay[1])}`
                    : [
                        x.yes ? `YES ${usd(x.yes.bid)} / ${usd(x.yes.ask)}` : "No HyperCore book here",
                        x.next ? `next call ${inMin(x.next.at)}` : "no call scheduled",
                        x.proposed ? "result proposed, resolving" : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                </span>
              </button>
            ))
          )}
        </div>
      </section>

      <section className="panel v2-board">
        <div className="panel-title">
          <div>
            <LockKeyhole size={17} />
            <h2>Your outcomes</h2>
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
              <p className="muted">
                Margin: <strong>{margin === undefined ? "—" : usd(Number(margin.spendable) / 1e6)}</strong>
                {margin && margin.waiting > 0n && ` (+${usd(Number(margin.waiting) / 1e6)} arriving)`} (your perps margin;
                add or move it on <a href="/v2/perps">Perps</a>).{" "}
                <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void run("Reading the pool", refresh)}>
                  Refresh
                </Button>
              </p>

              {m && (
                <div style={{ display: "grid", gap: 8 }}>
                  <strong>{m.question}</strong>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {SIDES.map((s, i) => (
                      <Button key={s} variant={form.side === i ? "default" : "outline"} onClick={() => setForm((f) => ({ ...f, side: i as 0 | 1, limit: "" }))}>
                        Buy {s}
                        {sideAsk(m, i as 0 | 1) !== null && ` ${usd(sideAsk(m, i as 0 | 1)!)}`}
                      </Button>
                    ))}
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    {STAKES.map((s) => (
                      <Button key={s} variant={form.stake === s ? "default" : "outline"} onClick={() => setForm((f) => ({ ...f, stake: s }))}>
                        {usd(s)}
                      </Button>
                    ))}
                    <label className="muted" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      max price
                      <Input
                        style={{ width: 90 }}
                        inputMode="decimal"
                        placeholder="0.60"
                        value={limitTxt}
                        onChange={(e) => setForm((f) => ({ ...f, limit: e.target.value }))}
                      />
                    </label>
                  </div>
                  <p className="muted">
                    {!m.next
                      ? "No call is taking orders for this market yet."
                      : qty === 0n
                        ? "Set a max price between $0.01 and $0.99."
                        : `Up to ${qty} ${SIDES[form.side]} shares at ${usd(Number(lim) / 1e6)} or less, in the call ${inMin(m.next.at)}. What does not fill, and the difference to the call's price, comes back as margin. Each share pays $1 if ${SIDES[form.side]} wins.`}
                  </p>
                  <Button className="main-button" disabled={!!busy || !m.next || qty === 0n} onClick={() => void buy()}>
                    Buy {SIDES[form.side]} for {usd(form.stake)}
                  </Button>
                </div>
              )}

              {H.holdings.length > 0 && (
                <div style={{ display: "grid", gap: 6 }}>
                  <strong>Your shares</strong>
                  {H.holdings.map((h) => {
                    const mk = byId.get(h.market);
                    const key = String(h.commitment);
                    const bid = mk ? sideBid(mk, h.side) : null;
                    const at = sellAt[key] ?? (bid !== null ? Math.max(0.01, bid).toFixed(2) : "");
                    return (
                      <div key={key} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                        <span>
                          {String(h.shares)} {SIDES[h.side]} · {mk?.question ?? `market ${h.market}`}
                        </span>
                        {mk?.resolved ? (
                          <Button size="sm" disabled={!!busy || !h.inTree} onClick={() => void claim(h)}>
                            Claim {usd(Number(h.shares * mk.resolved.pay[h.side]) / 1e6)}
                          </Button>
                        ) : (
                          <>
                            <Input
                              style={{ width: 80 }}
                              inputMode="decimal"
                              placeholder="min"
                              value={at}
                              onChange={(e) => setSellAt((s) => ({ ...s, [key]: e.target.value }))}
                            />
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={!!busy || !h.inTree || !mk?.next}
                              onClick={() => void sell(h, BigInt(Math.round(Number(at) * 1e6) || 0))}
                            >
                              Sell into the next call
                            </Button>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {H.outcomeOrders.length > 0 && (
                <div style={{ display: "grid", gap: 6 }}>
                  <strong>Your orders</strong>
                  {H.outcomeOrders.map((o) => (
                    <div key={String(o.commitment)} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                      <span>
                        {o.buy ? "Buy" : "Sell"} {String(o.qty)} {SIDES[o.side]} at {o.buy ? "≤" : "≥"} {usd(Number(o.limitUsd) / 1e6)} · call {o.id} ·{" "}
                        {o.status === "settled"
                          ? o.filled !== null
                            ? o.filled === 0n
                              ? "not filled, all back"
                              : `filled ${o.filled} at ${usd(Number(o.price) / 1e6)}`
                            : "settled, reading the result"
                          : o.status === "resting"
                            ? "waiting for its call"
                            : o.status === "voided"
                              ? "the call was voided: take it back"
                              : "taken back"}
                      </span>
                      {(o.status === "voided" || (o.status === "resting" && o.call?.pinnedAt === 0)) && (
                        <Button size="sm" variant="outline" disabled={!!busy} onClick={() => void takeBack(o)}>
                          Take back
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
          {busy && (
            <p className="muted">
              <Loader2 size={14} className="animate-spin" style={{ display: "inline" }} /> {busy}…
            </p>
          )}
          {error && (
            <p className="verify-bad" role="alert">
              {error}
            </p>
          )}
        </div>
      </section>
    </>
  );
}

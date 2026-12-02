// Call replay for the V2 preview (local dev only, never built for production and never published): a settled spot call
// replayed step by step from the bundled replay (src/shielded/v2/replay.ts, built by circuits_v2/preview.fixture.ts),
// ending with a check that the replayed fills are the real shard proofs' public fills, and that those proofs verify.
import { useEffect, useRef, useState } from "react";
import { LAYOUTS, verifyShard } from "@/shielded/v2/verify";
import type { Replay } from "@/shielded/v2/replay";

type Bundle = { keys: Record<string, string>; calls: Record<string, { proofs: string[]; inputs: string[][] }>; replay: Record<string, Replay> };
const bundle = () => import("@/shielded/v2/preview-fixtures.json").then((m) => m.default as unknown as Bundle);
const bytes = (hex: string) => new Uint8Array(hex.slice(2).match(/../g)!.map((b) => parseInt(b, 16)));
const usd = (micro: number) => `$${(micro / 1e6).toLocaleString("en", { maximumFractionDigits: 2 })}`;
const eth = (micro: number) => `${(micro / 1e6).toLocaleString("en", { maximumFractionDigits: 2 })} UETH`;

const STEPS = [
  { title: "Sealed orders arrive", say: "Traders send orders sealed. The chain sees one commitment a slot: no side, size or price." },
  { title: "The price is pinned", say: "At the call time the pool pins the reference price. Only prices inside the band around it can clear." },
  { title: "The book opens", say: "The orders are opened with the sealing key. At each candidate price: how much would buy, how much would sell." },
  { title: "One clearing price", say: "The price where the most crosses. Everyone who trades, trades at it." },
  { title: "Fills land", say: "Orders better than the price fill first, then the ones at it share pro rata. Each fill is a new private note." },
  { title: "Proven, and checked here", say: "The replay's fills must be exactly the notes the settlement proofs state, and the proofs must verify." },
] as const;

const CALLS = [
  { key: "call", label: "70 orders · 2 shards" },
  { key: "call256", label: "256 orders · 4 shards" },
] as const;

const CSS =
  ".replay{border:1px solid #ffffff1c;padding:16px 18px;display:grid;gap:14px;background:#0c1115}.replay-steps{display:flex;flex-wrap:wrap;gap:6px}.replay-steps button{font:11px monospace;letter-spacing:.06em;padding:5px 8px;border:1px solid #ffffff1c;background:none;color:#8fa3af;cursor:pointer}.replay-steps button.on{color:#07090b;background:#ff4c21;border-color:#ff4c21}.replay-steps button.done{color:#e8f1f5}.replay-slots{display:flex;flex-wrap:wrap;gap:3px}.replay-slots i{width:12px;height:12px;display:block;background:#2a343b}.replay-slots i.buy{background:#5fd39a}.replay-slots i.sell{background:#ff8a70}.replay-slots i.out{outline:1px solid #ffffff40;outline-offset:-1px}.replay-legend{display:flex;flex-wrap:wrap;gap:16px;font:11px monospace;color:#8fa3af}.replay-legend b{color:#e8f1f5;font-weight:400}.replay-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}.replay-stats>div{border:1px solid #ffffff14;padding:8px 10px}.replay-stats b{display:block;font-size:18px;font-weight:500}.replay-stats small{font:10.5px monospace;color:#8fa3af;letter-spacing:.06em}.replay svg{width:100%;height:auto;display:block}.replay-ok{color:#5fd39a}.replay-bad{color:#ff6b57}";

/** The book: cumulative demand (buyers) and supply (sellers) at each candidate price, and p* once found. */
function Book({ r, showStar }: { r: Replay; showStar: boolean }) {
  const W = 640;
  const H = 230;
  const pad = { l: 52, r: 14, t: 12, b: 34 };
  const max = Math.max(...r.levels.map((l) => Math.max(l.demand, l.supply)));
  const x = (i: number) => pad.l + (i * (W - pad.l - pad.r)) / Math.max(1, r.levels.length - 1);
  const y = (q: number) => H - pad.b - (q / max) * (H - pad.t - pad.b);
  const line = (k: "demand" | "supply") => r.levels.map((l, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(l[k]).toFixed(1)}`).join(" ");
  const star = r.levels.findIndex((l) => l.price === r.pStar);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Demand and supply at each candidate price">
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line x1={pad.l} x2={W - pad.r} y1={y(max * f)} y2={y(max * f)} stroke="#ffffff12" />
          <text x={pad.l - 6} y={y(max * f) + 4} textAnchor="end" fontSize="10" fill="#8fa3af" fontFamily="monospace">
            {(max * f / 1e6).toFixed(0)}
          </text>
        </g>
      ))}
      {r.levels.map((l, i) =>
        i % 2 === 0 || i === r.levels.length - 1 ? (
          <text key={l.price} x={x(i)} y={H - 12} textAnchor="middle" fontSize="10" fill="#8fa3af" fontFamily="monospace">
            {(l.price / 1e6).toFixed(1)}
          </text>
        ) : null,
      )}
      <path d={line("demand")} fill="none" stroke="#5fd39a" strokeWidth="2.2" />
      <path d={line("supply")} fill="none" stroke="#ff8a70" strokeWidth="2.2" />
      {showStar && star >= 0 && (
        <g>
          <line x1={x(star)} x2={x(star)} y1={pad.t} y2={H - pad.b} stroke="#ff4c21" strokeDasharray="4 3" strokeWidth="1.5" />
          <circle cx={x(star)} cy={y(r.volume)} r="4.5" fill="#ff4c21" />
          <text x={x(star) + 7} y={pad.t + 12} fontSize="11" fill="#ff4c21" fontFamily="monospace">
            p* {usd(r.pStar)}
          </text>
        </g>
      )}
      <text x={pad.l} y={H - 1} fontSize="10" fill="#5f717c" fontFamily="monospace">
        price (USD) · quantity (UETH)
      </text>
    </svg>
  );
}

export function CallReplay() {
  const [which, setWhich] = useState<(typeof CALLS)[number]["key"]>("call");
  const [b, setB] = useState<Bundle | null>(null);
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [check, setCheck] = useState<string[]>([]);
  const checked = useRef(""); // the call whose proofs were checked (the check runs once per call)
  useEffect(() => {
    void bundle().then(setB);
  }, []);
  useEffect(() => {
    setStep(0);
    setCheck([]);
    checked.current = "";
  }, [which]);
  useEffect(() => {
    if (!playing) return;
    if (step >= STEPS.length - 1) {
      setPlaying(false);
      return;
    }
    const t = setTimeout(() => setStep((s) => s + 1), 1800);
    return () => clearTimeout(t);
  }, [playing, step]);

  // step 6: the replayed fills and refunds against the proofs' own public inputs, then each proof verified
  useEffect(() => {
    if (step !== 5 || !b || checked.current === which) return;
    checked.current = which;
    let live = true;
    let finished = false;
    void (async () => {
      const r = b.replay[which]!;
      const call = b.calls[which]!;
      const h = LAYOUTS.auction_clear_v2.header;
      let same = 0;
      let words = 0;
      call.inputs.forEach((w, k) => {
        for (let j = 0; j < 64; j++) {
          words += 2;
          if (w[h + 64 + j] === r.fills[k]![j]) same++;
          if (w[h + 128 + j] === r.residuals[k]![j]) same++;
        }
      });
      const out = [`${same === words ? "✓" : "✗"} ${same} of ${words} fill and refund slots (${call.inputs.length} shards × 64 × 2) in the replay are the proofs' own public inputs, word for word`];
      if (live) setCheck([...out, "Verifying the shard proofs…"]);
      const vk = bytes(b.keys.auction_clear_v2!);
      for (let k = 0; k < call.proofs.length; k++) {
        const ok = await verifyShard(vk, bytes(call.proofs[k]!), call.inputs[k]!);
        out.push(`${ok ? "✓" : "✗"} shard ${k + 1} of ${call.proofs.length}: proof ${ok ? "verifies" : "does NOT verify"}`);
        if (live) setCheck([...out]);
      }
      finished = true;
    })();
    return () => {
      live = false;
      if (!finished) checked.current = ""; // left before the check finished: run it again next time
    };
  }, [step, b, which]);

  if (!b) return <p className="muted">Loading the replay…</p>;
  const r = b.replay[which]!;
  const opened = step >= 2;
  const filledShown = step >= 4;
  const full = r.orders.filter((o) => o.filled === o.qty).length;
  const part = r.orders.filter((o) => o.filled > 0 && o.filled < o.qty).length;
  const none = r.orders.filter((o) => o.filled === 0).length;
  return (
    <div className="replay">
      <style>{CSS}</style>
      <div className="replay-legend">
        {CALLS.map((c) => (
          <button key={c.key} type="button" className="exit-link" onClick={() => setWhich(c.key)} style={{ opacity: which === c.key ? 1 : 0.55 }}>
            {c.label}
          </button>
        ))}
        <span>
          <button type="button" className="exit-link" onClick={() => setStep((s) => Math.max(0, s - 1))}>
            ‹ Back
          </button>{" "}
          <button type="button" className="exit-link" onClick={() => setStep((s) => Math.min(STEPS.length - 1, s + 1))}>
            Next ›
          </button>{" "}
          <button
            type="button"
            className="exit-link"
            onClick={() => {
              if (step >= STEPS.length - 1) setStep(0);
              setPlaying((p) => !p);
            }}
          >
            {playing ? "Pause" : "Play"}
          </button>
        </span>
      </div>
      <div className="replay-steps">
        {STEPS.map((s, i) => (
          <button key={s.title} type="button" className={i === step ? "on" : i < step ? "done" : ""} onClick={() => setStep(i)}>
            {i + 1}. {s.title}
          </button>
        ))}
      </div>
      <p>
        <strong>{STEPS[step]!.title}.</strong> <span className="muted">{STEPS[step]!.say}</span>
      </p>

      <div className="replay-slots" aria-label="the call's slots">
        {r.orders.map((o, i) => (
          <i
            key={i}
            className={opened ? `${o.buy ? "buy" : "sell"}${filledShown && o.filled === 0 ? " out" : ""}` : ""}
            title={opened ? `${o.buy ? "buy" : "sell"} ${eth(o.qty)} ≤ ${usd(o.limitUsd)}${filledShown ? ` · filled ${eth(o.filled)}` : ""}` : r.commitments[i]}
            style={filledShown ? { opacity: o.filled === 0 ? 0.18 : 0.35 + (0.65 * o.filled) / o.qty } : undefined}
          />
        ))}
      </div>
      <div className="replay-legend">
        {!opened ? (
          <span>
            <b>{r.count}</b> sealed slots · slot 1 on chain: <b>{r.commitments[0]!.slice(0, 18)}…</b>
          </span>
        ) : (
          <>
            <span>
              <b>■</b> <span style={{ color: "#5fd39a" }}>buy</span> · <span style={{ color: "#ff8a70" }}>sell</span>
            </span>
            {filledShown && <span>brighter = more filled · faint = not crossed</span>}
          </>
        )}
      </div>

      {step >= 1 && (
        <div className="replay-stats">
          <div>
            <b>{usd(r.refUsd)}</b>
            <small>REFERENCE PRICE</small>
          </div>
          <div>
            <b>
              {usd(r.lo)} – {usd(r.hi)}
            </b>
            <small>BAND (±{(((r.hi - r.refUsd) / r.refUsd) * 100).toFixed(0)}%)</small>
          </div>
          {step >= 3 && (
            <div>
              <b>{usd(r.pStar)}</b>
              <small>CLEARING PRICE p*</small>
            </div>
          )}
          {step >= 3 && (
            <div>
              <b>{eth(r.volume)}</b>
              <small>CROSSED</small>
            </div>
          )}
          {filledShown && (
            <div>
              <b>
                {full} · {part} · {none}
              </b>
              <small>FULL · PARTLY · NOT FILLED</small>
            </div>
          )}
        </div>
      )}

      {step >= 2 && <Book r={r} showStar={step >= 3} />}
      {step >= 3 && <p className="muted">{r.reason}</p>}
      {step === 5 && (
        <div style={{ display: "grid", gap: 4 }}>
          {check.map((l) => (
            <small key={l} className={l.startsWith("✓") ? "replay-ok" : l.startsWith("✗") ? "replay-bad" : "muted"}>
              {l}
            </small>
          ))}
          <small className="muted">
            Public on chain: the {r.count} commitments, p*, the volume and the output notes. The opened orders (step 3) are what only the sealing key sees:
            this replay is of the test call whose orders we know.
          </small>
        </div>
      )}
    </div>
  );
}

// ── the same replay of any call read from a V2 pool on chain: the public view ─────────────────────────────────────────
// A chain shows the sealed slots, the pinned prices, p*, the volume and the output notes, but never the opened book: so
// step 3 stays sealed, and step 5 counts new notes without saying which orders filled.
const manifests = import.meta.glob("../../contracts/deployments/*-v2.json", { eager: true, import: "default" }) as Record<string, Record<string, string>>;
const localPool = Object.entries(manifests).find(([k]) => k.endsWith("/31337-v2.json"))?.[1]?.PoolV2H ?? "";

const PUBLIC_STEPS = [
  { title: "Sealed orders arrive", say: "Read from the pool's events: one commitment a slot. The chain never shows a side, size or price." },
  { title: "The price is pinned", say: "What the pool pinned at the call time, read from the chain: the reference, its band, the quote price." },
  { title: "The book stays sealed", say: "Only the sealing key opens the orders, inside the settlement. Nobody reading the chain sees who wanted what." },
  { title: "One clearing price", say: "From the settle transaction: the price and the volume every trade in the call cleared at." },
  { title: "Notes land", say: "Each order gets new private notes (its fill and what is left). Which orders filled is not public." },
  { title: "Proven, and checked here", say: "Every shard's inputs rebuilt from the chain and its proof verified in this browser, with the key the deployed verifier holds." },
] as const;

export function ChainReplay() {
  const [rpc, setRpc] = useState("http://127.0.0.1:8545");
  const [pool, setPool] = useState(localPool);
  const [calls, setCalls] = useState<{ id: number; pStar: bigint; block: number }[] | null>(null);
  const [c, setC] = useState<import("@/shielded/v2/chain").ChainCall | null>(null);
  const [step, setStep] = useState(0);
  const [check, setCheck] = useState<string[]>([]);
  const [err, setErr] = useState("");
  const load = async () => {
    setErr("");
    try {
      const { settledCalls } = await import("@/shielded/v2/chain");
      setCalls((await settledCalls(rpc, pool)).map((s) => ({ id: s.id, pStar: s.pStar, block: s.block })));
    } catch (e) {
      setErr(`${(e as Error)?.message ?? e} (is the local chain running?)`);
    }
  };
  const open = async (id: number) => {
    setErr("");
    setStep(0);
    setCheck([]);
    try {
      const { readSpotCall } = await import("@/shielded/v2/chain");
      setC(await readSpotCall(rpc, pool, id));
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    }
  };
  useEffect(() => {
    if (step !== 5 || !c || check.length) return;
    void (async () => {
      const out: string[] = [];
      const b = await bundle();
      const vk = bytes(b.keys.auction_clear_v2!);
      for (const [k, inputs] of c.inputs.entries()) {
        const ok = await verifyShard(vk, bytes(c.proofs[k]!), inputs);
        out.push(`${ok ? "✓" : "✗"} shard ${k + 1} of ${c.inputs.length}: ${inputs.length} inputs rebuilt from the chain, proof ${ok ? "verifies" : "does NOT verify"}`);
        setCheck([...out]);
      }
      const { JsonRpcProvider } = await import("ethers");
      const { keyInCode } = await import("@/shielded/verify-clearing");
      const code = await new JsonRpcProvider(rpc, undefined, { staticNetwork: true }).getCode(c.verifier);
      out.push(`${keyInCode(vk, code) ? "✓" : "✗"} the key is the one deployed at the pool's verifier (${c.verifier.slice(0, 10)}…)`);
      setCheck([...out]);
    })();
  }, [step, c, check.length, rpc]);

  const slots = c ? c.list.map((x, i) => ({ used: BigInt(x) !== 0n, out: ((c.excluded >> BigInt(i)) & 1n) === 1n })) : [];
  const used = slots.filter((s) => s.used).length;
  const h = c?.header.map((w) => Number(BigInt(w))) ?? [];
  const [refUsd, bandBps, quoteUsd] = [h[4] ?? 0, h[5] ?? 0, h[6] ?? 0];
  const outputs = c ? c.shards.flatMap((s) => [...s.fills, ...s.residuals]).filter((x) => BigInt(x) !== 0n).length : 0;
  return (
    <div className="replay">
      <style>{CSS}</style>
      <div className="replay-legend" style={{ alignItems: "center" }}>
        <input aria-label="RPC URL" value={rpc} onChange={(e) => setRpc(e.target.value)} style={{ minWidth: 200 }} />
        <input aria-label="PoolV2 address" value={pool} onChange={(e) => setPool(e.target.value)} placeholder="PoolV2 address" style={{ minWidth: 330 }} />
        <button type="button" className="exit-link" disabled={!pool} onClick={() => void load()}>
          Load settled calls
        </button>
      </div>
      {err && <small className="replay-bad">{err}</small>}
      {calls && (
        <div className="replay-legend">
          {calls.length === 0 ? (
            <span>No settled call on this pool yet.</span>
          ) : (
            calls.map((s) => (
              <button key={s.id} type="button" className="exit-link" style={{ opacity: c?.id === s.id ? 1 : 0.6 }} onClick={() => void open(s.id)}>
                Call {s.id} · p* {usd(Number(s.pStar))}
              </button>
            ))
          )}
        </div>
      )}
      {c && (
        <>
          <div className="replay-legend">
            <button type="button" className="exit-link" onClick={() => setStep((s) => Math.max(0, s - 1))}>
              ‹ Back
            </button>
            <button type="button" className="exit-link" onClick={() => setStep((s) => Math.min(PUBLIC_STEPS.length - 1, s + 1))}>
              Next ›
            </button>
            <span>
              call {c.id} · settled in block <b>{c.block}</b> · tx <b>{c.tx.slice(0, 12)}…</b>
            </span>
          </div>
          <div className="replay-steps">
            {PUBLIC_STEPS.map((s, i) => (
              <button key={s.title} type="button" className={i === step ? "on" : i < step ? "done" : ""} onClick={() => setStep(i)}>
                {i + 1}. {s.title}
              </button>
            ))}
          </div>
          <p>
            <strong>{PUBLIC_STEPS[step]!.title}.</strong> <span className="muted">{PUBLIC_STEPS[step]!.say}</span>
          </p>
          <div className="replay-slots" aria-label="the call's slots">
            {slots.map((s, i) =>
              s.used ? <i key={i} className={step >= 4 && s.out ? "out" : ""} title={"0x" + BigInt(c.list[i]!).toString(16).padStart(64, "0")} style={step >= 4 && s.out ? { opacity: 0.25 } : undefined} /> : null,
            )}
          </div>
          <div className="replay-legend">
            <span>
              <b>{used}</b> sealed orders · slot 1 on chain: <b>{"0x" + BigInt(c.list.find((x) => BigInt(x) !== 0n) ?? 0).toString(16).padStart(64, "0").slice(0, 14)}…</b>
            </span>
            {step >= 4 && <span>{c.fairness.summary}</span>}
          </div>
          {step >= 1 && (
            <div className="replay-stats">
              <div>
                <b>{usd(refUsd)}</b>
                <small>REFERENCE PRICE</small>
              </div>
              <div>
                <b>
                  {usd((refUsd * (10_000 - bandBps)) / 10_000)} – {usd((refUsd * (10_000 + bandBps)) / 10_000)}
                </b>
                <small>BAND (±{bandBps / 100}%)</small>
              </div>
              <div>
                <b>{usd(quoteUsd)}</b>
                <small>QUOTE PRICE</small>
              </div>
              {step >= 3 && (
                <div>
                  <b>{usd(Number(c.pStar))}</b>
                  <small>CLEARING PRICE p*</small>
                </div>
              )}
              {step >= 3 && (
                <div>
                  <b>{eth(Number(c.volume))}</b>
                  <small>CROSSED</small>
                </div>
              )}
              {step >= 4 && (
                <div>
                  <b>{outputs}</b>
                  <small>NEW PRIVATE NOTES</small>
                </div>
              )}
            </div>
          )}
          {step === 2 && <p className="muted">Sides, sizes and limits: not on chain. The operator's view of this step is the test-call replay above.</p>}
          {step === 5 && (
            <div style={{ display: "grid", gap: 4 }}>
              {(check.length ? check : ["Verifying the shard proofs…"]).map((l) => (
                <small key={l} className={l.startsWith("✓") ? "replay-ok" : l.startsWith("✗") ? "replay-bad" : "muted"}>
                  {l}
                </small>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

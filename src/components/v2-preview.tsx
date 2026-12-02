// V2 preview (local dev only, never built for production and never published; see src/routes/v2.tsx): one shielded
// balance across every V2 note kind, and each product's sealed order built by the SDK and checked against its compiled
// circuit in the browser. Uses a demo account until M12 wires the deployed desks.
import type { CompiledCircuit } from "@noir-lang/noir_js";
import { useEffect, useState } from "react";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { blind, ownerPub, ready } from "@/shielded/protocol";
import { warm } from "@/shielded/prove.worker";
import { NOTE_KIND, noteV2 } from "@/shielded/v2/notes";
import { type Built, type OwnedNote, V2Account } from "@/shielded/v2/sdk";
import { type Act, CLAIMS, type Step, type StepUpdate, perform, proverThreads as threads } from "@/shielded/v2/theater";
import { LAYOUTS, type SettleCircuit, type Shard, type Word, outcomeCall, poolCall, squareCall, ticketCall, verifyShard } from "@/shielded/v2/verify";
import { tierKey } from "@/shielded/v2/tiers";
import { fairnessOf } from "@/shielded/v2/fairness";
import { CallReplay, ChainReplay } from "@/components/v2-replay";
import { ReadFromChain } from "@/components/v2-chain";
import { RiskView } from "@/components/v2-risk";
import { RecurringOrders } from "@/components/v2-recurring";
import { TradeReceipt } from "@/components/v2-receipt";
import { ClaimLinks } from "@/components/v2-claim";
import { LiquidationGuard } from "@/components/v2-guard";
import { LiveAccount } from "@/components/v2-app";
import { checkFunds, fundsContext } from "@/shielded/v2/funds";
import { checkStatement, periodRoot, statementContext } from "@/shielded/v2/statement";
import { rootOf } from "@/shielded/protocol";

const circuits = import.meta.glob("../../circuits_v2/target/*.json");
const USDC = 0x7e8n;
const UETH = 0xc9f9n;
const UNIT = 10n ** 12n;
const SECRET = 4242n;

function demo() {
  const owner = ownerPub(SECRET);
  const notes: OwnedNote[] = [
    { kind: "Asset", asset: USDC, amount: 500_000_000n, aux: 0n, blinding: 11n, label: 31n, leaf: 0 },
    { kind: "Asset", asset: UETH, amount: 2_000_000n * UNIT, aux: 0n, blinding: 12n, label: 32n, leaf: 1 },
    { kind: "Margin", asset: USDC, amount: 900_000_000n, aux: 0n, blinding: 13n, label: 33n, leaf: 2 },
    { kind: "Outcome", asset: 7n, amount: 40n, aux: 0n, blinding: 14n, label: 34n, leaf: 3 },
    { kind: "Square", asset: 6n, amount: 3_000_000n, aux: 0n, blinding: 15n, label: 35n, leaf: 4 },
    { kind: "Asset", asset: USDC, amount: 300_000_000n, aux: 0n, blinding: 16n, label: 36n, leaf: 5 },
  ];
  const leaves = notes.map((n) => noteV2(NOTE_KIND[n.kind], n.asset, n.amount, n.aux, owner, n.blinding, n.label));
  return { acct: new V2Account(SECRET, leaves, notes), root: rootOf(leaves) };
}

const PRODUCTS: { name: string; build: (a: V2Account) => Built }[] = [
  { name: "Spot: buy 1 UETH ≤ $2,000", build: (a) => a.spotOrder({ asset: UETH, unit: UNIT, quoteToken: USDC, quoteUnit: 1n, buy: true, qty: 1_000_000n, limitUsd: 2_000_000_000n, lock: 250_000_000n, salt: 901n, minLock: [20_000n, 25_000_000n] }) },
  { name: "Outcome: buy 40 NO ≤ $0.40", build: (a) => a.outcomeOrder({ market: 7n, side: 1, buy: true, qty: 40n, limitUsd: 400_000n, lock: 20_000_000n, salt: 903n, quoteToken: USDC, quoteUnit: 1n, minAmount: [10_000_000n, 1n] }) },
  { name: "Outcome: sell 25 YES ≥ $0.55", build: (a) => a.outcomeOrder({ market: 7n, side: 0, buy: false, qty: 25n, limitUsd: 550_000n, lock: 25n, salt: 904n, quoteToken: USDC, quoteUnit: 1n, minAmount: [10_000_000n, 1n] }) },
  { name: "Square: mint $300", build: (a) => a.squareOrder({ market: 6n, mint: true, amount: 300_000_000n, limit: 61_000_000_000n, salt: 905n, quoteToken: USDC, quoteUnit: 1n, minAmount: [25_000_000n, 1000n] }) },
  { name: "Capped Ticket: long 0.1 BTC, $200 margin", build: (a) => a.ticketOpen({ market: 3n, long: true, qty: 100_000n, limitUsd: 61_000_000_000n, margin: 200_000_000n, salt: 907n, quoteToken: USDC, quoteUnit: 1n, minMargin: 10_000_000n }) },
  { name: "Tier perk: claim tier 2 ($5)", build: (a) => a.tierClaim({ epoch: 2930n, entries: [{ key: tierKey(1n), tier: 2 }, { key: a.tierKey(), tier: 3 }], minTier: 2, amount: 5_000_000n, quoteToken: USDC, quoteUnit: 1n, blinding: 77n }) },
];

// settled V2 calls with real shard proofs (contracts/test/v2/fixtures), until the testnet run gives chain ones
// (bundled by circuits_v2/preview.fixture.ts: the dev server does not serve the extensionless proof files)
type Bundle = { keys: Record<string, string>; calls: Record<string, { settle: Record<string, never>; proofs: string[]; inputs: string[][] }> };
const bundle = () => import("@/shielded/v2/preview-fixtures.json").then((m) => m.default as unknown as Bundle);
const bytes = (hex: string) => new Uint8Array(hex.slice(2).match(/../g)!.map((b) => parseInt(b, 16)));

const CALLS: { name: string; file: string; circuit: SettleCircuit; shards: number }[] = [
  { name: "Spot call, 70 orders", file: "call", circuit: "auction_clear_v2", shards: 2 },
  { name: "Spot call, 256 orders", file: "call256", circuit: "auction_clear_v2", shards: 4 },
  { name: "Square call", file: "square", circuit: "square_clear", shards: 2 },
  { name: "Outcome call", file: "outcome", circuit: "outcome_cross", shards: 2 },
  { name: "Capped Ticket call", file: "ticket", circuit: "ticket_clear_v2", shards: 2 },
];

/** Rebuilds every shard's inputs from the settle data and verifies each shard proof. */
async function verifyCall(c: (typeof CALLS)[number], onShard: (line: string) => void) {
  const b = await bundle();
  const call = b.calls[c.file]!;
  const fx = call.settle;
  const first = call.inputs[0]!; // the pinned values, as the chain gives them (read from the first shard's proof here)
  const header = first.slice(0, LAYOUTS[c.circuit].header);
  const shardsFx = fx.shards as { fills: string[]; residuals?: string[]; refunds?: string[]; rolls?: boolean[]; newTags?: string[]; newGens?: Word[]; stateOut: string }[];
  const tail = LAYOUTS[c.circuit].header + LAYOUTS[c.circuit].arrays * 64;
  let rebuilt: string[][];
  const list: string[] = c.circuit === "ticket_clear_v2" ? (fx.orders as { commitment: string }[]).map((o) => o.commitment) : fx.commitments;
  if (c.circuit === "auction_clear_v2") {
    const shards: Shard[] = shardsFx.map((s) => ({ fills: s.fills, residuals: s.residuals!, extra: [s.rolls!], stateOut: s.stateOut }));
    rebuilt = poolCall(header, fx.commitments, shards, { feeOwner: first[tail]!, feeNote: fx.feeNote, roll: BigInt(first[tail + 2]!) === 1n, excluded: 0n });
  } else if (c.circuit === "square_clear") {
    rebuilt = squareCall(header, fx.commitments, shardsFx.map((s) => ({ fills: s.fills, residuals: s.refunds!, stateOut: s.stateOut })), fx.totals);
  } else if (c.circuit === "outcome_cross") {
    rebuilt = outcomeCall(header, fx.commitments, shardsFx.map((s) => ({ fills: s.fills, residuals: s.residuals!, stateOut: s.stateOut })), { feeOwner: first[tail]!, feeNote: fx.feeNote, totals: fx.totals });
  } else {
    const dead = shardsFx.map((_, k) => call.inputs[k]!.slice(13 + 5 * 64, 13 + 6 * 64)); // from the ticket book's state, as the chain gives it
    const shards: Shard[] = shardsFx.map((s, k) => ({ fills: s.fills, residuals: s.residuals!, extra: [s.newTags!, s.newGens!, dead[k]!], stateOut: s.stateOut }));
    rebuilt = ticketCall(header, list, shards, [fx.payouts, fx.released]);
  }
  const vk = bytes(b.keys[c.circuit]!);
  let all = true;
  for (let k = 0; k < c.shards; k++) {
    const t = performance.now();
    const ok = await verifyShard(vk, bytes(call.proofs[k]!), rebuilt[k]!);
    all &&= ok;
    onShard(`${ok ? "✓" : "✗"} shard ${k + 1} of ${c.shards}: ${rebuilt[k]!.length} inputs rebuilt, proof ${ok ? "verifies" : "does NOT verify"} (${Math.round(performance.now() - t)} ms)`);
  }
  // Fairness watch: who the proof left out (a spot call's settle mask; the fixtures settle with none) and who got a fill
  const fair = fairnessOf(c.circuit, list, 0n);
  const filled = shardsFx.flatMap((s) => s.fills).filter((f, i) => BigInt(f) !== 0n && BigInt(list[i] ?? 0) !== 0n).length;
  onShard(`Fairness: ${fair.summary} ${filled} of ${fair.orders} got a fill.`);
  return all;
}

function VerifyCalls() {
  const [lines, setLines] = useState<Record<string, string[]>>({});
  const run = async (c: (typeof CALLS)[number]) => {
    setLines((l) => ({ ...l, [c.name]: ["Rebuilding and verifying…"] }));
    try {
      const out: string[] = [];
      const ok = await verifyCall(c, (line) => {
        out.push(line);
        setLines((l) => ({ ...l, [c.name]: [...out] }));
      });
      setLines((l) => ({ ...l, [c.name]: [...out, ok ? `✓ every shard of the call verifies against ${c.circuit}` : "✗ a shard does not verify"] }));
    } catch (e) {
      setLines((l) => ({ ...l, [c.name]: [`✗ ${(e as Error)?.message ?? e}`] }));
    }
  };
  return (
    <div className="verify-list">
      {CALLS.map((c) => (
        <div key={c.name} className="verify-row">
          <strong>{c.name}</strong>
          <span>
            <button type="button" className="exit-link" onClick={() => void run(c)}>
              Verify in my browser
            </button>{" "}
            <small className="muted">{c.shards} shards · {c.circuit}</small>
          </span>
          {(lines[c.name] ?? []).map((l, i) => (
            <small key={i} className={l.startsWith("✗") ? "verify-bad" : "muted"}>
              {l}
            </small>
          ))}
        </div>
      ))}
    </div>
  );
}

const STEPS: { step: Step; label: string }[] = [
  { step: "witness", label: "Build the witness from your notes" },
  { step: "solve", label: "Check every constraint of the circuit" },
  { step: "prove", label: "Generate the zero-knowledge proof" },
  { step: "verify", label: "Verify it, as the chain's verifier will" },
];

const THEATER_CSS = ".theater{margin-top:10px;border:1px solid #ffffff1c;padding:16px 18px;display:grid;gap:12px;background:#0c1115}.theater-steps{list-style:none;padding:0;margin:0;display:grid;gap:6px}.theater-steps li{display:grid;grid-template-columns:20px 1fr auto;gap:8px;font-size:14px;align-items:baseline}.theater-steps li.waiting{opacity:.5}.theater-steps li.done .theater-mark{color:#5fd39a}.theater-steps li.failed .theater-mark{color:#ff6b57}.theater-claims ul{margin:6px 0 0 18px;display:grid;gap:4px;font-size:13px;color:#c0ccd4}.theater-cards{display:grid;grid-template-columns:1fr 1fr;gap:12px}.theater-cards>div{display:grid;gap:4px;align-content:start;border:1px solid #ffffff14;padding:10px 12px}.theater-cards code{font-size:11.5px;word-break:break-all;color:#c9d3d9}@media (max-width:720px){.theater-cards{grid-template-columns:1fr}}";

/** Proof Theater: one order proven step by step, then what its proof says and what it hides. */
function Theater({ w }: { w: Built }) {
  const [steps, setSteps] = useState<Partial<Record<Step, StepUpdate>>>({});
  const [act, setAct] = useState<Act | null>(null);
  const [error, setError] = useState("");
  const [single, setSingle] = useState<{ many: number; one: number } | "running" | null>(null);
  const [mod, setMod] = useState<CompiledCircuit | null>(null);
  const compare = async () => {
    if (!mod) return;
    setSingle("running");
    try {
      // both again, warm (the first proof above also paid one-time setup), so the two times compare fairly
      const many = (await perform(mod, w.inputs, () => {}, threads())).ms.prove;
      const one = (await perform(mod, w.inputs, () => {}, 1)).ms.prove;
      setSingle({ many, one });
    } catch (e) {
      setSingle(null);
      setError((e as Error)?.message ?? String(e));
    }
  };
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        await warm();
        const mod = (await circuits[`../../circuits_v2/target/${w.circuit}.json`]!()) as { default: CompiledCircuit };
        if (live) setMod(mod.default);
        const a = await perform(mod.default, w.inputs, (u) => live && setSteps((s) => ({ ...s, [u.step]: u })), threads());
        if (live) setAct(a);
      } catch (e) {
        if (live) setError((e as Error)?.message ?? String(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [w]);
  return (
    <div className="theater">
      <style>{THEATER_CSS}</style>
      <p className="eyebrow orange">PROOF THEATER / {w.circuit}</p>
      <ol className="theater-steps">
        {STEPS.map(({ step, label }) => {
          const u = steps[step];
          return (
            <li key={step} className={u?.status ?? "waiting"}>
              <span className="theater-mark">{u?.status === "done" ? "✓" : u?.status === "failed" ? "✗" : u?.status === "running" ? "…" : "·"}</span>
              <span>{label}</span>
              <small className="muted">{u?.status === "done" ? `${u.ms} ms${u.detail ? ` · ${u.detail}` : ""}` : u?.status === "failed" ? u.detail : ""}</small>
            </li>
          );
        })}
      </ol>
      <div className="theater-claims">
        <strong>What this circuit proves</strong>
        <ul>
          {(CLAIMS[w.circuit] ?? []).map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </div>
      {error && <p className="verify-bad">{error}</p>}
      {act && (
        <div className="theater-cards">
          <div>
            <strong>What this proof says</strong>
            <small className="muted">Public: the chain and everyone see these.</small>
            {act.says.map((s) => (
              <code key={s.name}>
                {s.name}: {s.value}
              </code>
            ))}
          </div>
          <div>
            <strong>What it hides</strong>
            <small className="muted">Private: proven, but their values never leave this device.</small>
            {act.hides.map((h) => (
              <code key={h}>{h}</code>
            ))}
          </div>
        </div>
      )}
      {act && (
        <p className={act.verified ? "muted" : "verify-bad"}>
          {act.verified
            ? `Proof of ${act.proofBytes.toLocaleString("en")} bytes, generated in ${act.ms.prove} ms on ${act.threads} thread${act.threads > 1 ? "s" : ""} in your browser and verified. On chain, the desk's verifier would check the same bytes (after M12).`
            : "The proof did NOT verify."}
        </p>
      )}
      {act && act.threads > 1 && (
        <p className="muted">
          {single === null ? (
            <button type="button" className="exit-link" onClick={() => void compare()}>
              Compare: prove it again on all threads, then on 1
            </button>
          ) : single === "running" ? (
            "Proving again on all threads, then on 1…"
          ) : (
            `${act.threads} threads: ${single.many.toLocaleString("en")} ms · 1 thread: ${single.one.toLocaleString("en")} ms · ${(single.one / Math.max(1, single.many)).toFixed(1)}× faster`
          )}
        </p>
      )}
    </div>
  );
}

const FLOOR = 750_000_000n; // 750 USDC
const SESSION = 777n; // the counterparty's session key (demo)

/** Proof of funds: the prover's side (two notes, ≥ 750 USDC) and the counterparty's checks on what it receives. */
function FundsProof() {
  const [lines, setLines] = useState<string[]>([]);
  const run = async () => {
    await ready();
    const { acct, root } = demo(); // built here: React's dev tools cannot serialize a bigint-holding prop
    const out: string[] = [];
    const say = (l: string) => {
      out.push(l);
      setLines([...out]);
    };
    try {
      const context = fundsContext(SESSION, 12n);
      const w = acct.fundsFloor({ kind: "Asset", asset: USDC, floor: FLOOR, context, salt: BigInt(Date.now()) });
      say("You: proving at least 750 USDC from your two largest USDC notes…");
      await warm();
      const { Noir } = await import("@noir-lang/noir_js");
      const { Barretenberg, UltraHonkBackend } = await import("@aztec/bb.js");
      const mod = (await circuits["../../circuits_v2/target/funds_floor.json"]!()) as { default: CompiledCircuit };
      const hexed = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(hexed) : v);
      const { witness } = await new Noir(mod.default).execute(Object.fromEntries(Object.entries(w.inputs).map(([k, v]) => [k, hexed(v)])) as never);
      const t = performance.now();
      const api = await Barretenberg.new({ threads: threads() });
      const { proof, publicInputs } = await new UltraHonkBackend(mod.default.bytecode, api).generateProof(witness, { verifierTarget: "evm" }).finally(() => api.destroy());
      say(`You: proof of ${proof.length.toLocaleString("en")} bytes in ${Math.round(performance.now() - t)} ms. Sent: the root, USDC, the floor 750, two nullifiers, the session. Not sent: your balance, your notes.`);
      const vk = bytes((await bundle()).keys.funds_floor!);
      const chain = { knownRoot: async (r: bigint) => r === root, spent: async () => false }; // the demo pool's state; on testnet, PoolV2.knownRoot and PoolV2.spent
      const want = { context, kind: NOTE_KIND.Asset, asset: USDC, floor: FLOOR };
      const r = await checkFunds(vk, proof, publicInputs, want, chain);
      for (const [l, ok] of r.lines) say(`Counterparty: ${ok ? "✓" : "✗"} ${l}`);
      say(r.ok ? "✓ Counterparty: verified, this trader holds at least 750 USDC in the pool." : "✗ Counterparty: refused.");
      const other = await checkFunds(vk, proof, publicInputs, { ...want, context: fundsContext(SESSION + 1n, 12n) }, chain);
      say(other.ok ? "✗ Another counterparty accepted it: it should not." : "✓ Shown to another counterparty, the same proof is refused (bound to this session).");
    } catch (e) {
      say(`✗ ${(e as Error)?.message ?? e}`);
    }
  };
  return (
    <div className="verify-list">
      <div className="verify-row">
        <strong>Prove at least 750 USDC to an RFQ counterparty</strong>
        <span>
          <button type="button" className="exit-link" onClick={() => void run()}>
            Prove and check
          </button>{" "}
          <small className="muted">funds_floor · off chain, no contract</small>
        </span>
        {lines.map((l, i) => (
          <small key={i} className={l.startsWith("✗") ? "verify-bad" : "muted"}>
            {l}
          </small>
        ))}
      </div>
    </div>
  );
}

const ACCOUNTANT = 9001n; // the accountant's key (demo)
const PERIOD_ID = 202612n; // December 2026

/** Statement: three of your UETH fills among a real call's fills, proven as one total for one accountant. */
function Statement() {
  const [lines, setLines] = useState<string[]>([]);
  const run = async () => {
    const out: string[] = [];
    const say = (l: string) => {
      out.push(l);
      setLines([...out]);
    };
    try {
      await ready();
      const b = await bundle();
      const fill = (amount: bigint, salt: bigint): OwnedNote => ({ kind: "Asset", asset: UETH, amount, aux: 0n, blinding: blind(salt, 0n), label: 31n, leaf: 0 });
      const notes = [fill(3_000_000n * UNIT, 11n), fill(1_500_000n * UNIT, 12n), fill(500_000n * UNIT, 14n)];
      const acct = new V2Account(SECRET, [], notes);
      const mine = notes.map((n) => noteV2(NOTE_KIND.Asset, n.asset, n.amount, 0n, ownerPub(SECRET), n.blinding, n.label));
      // the period's fills: a real settled call's (the testnet run reads every call settled in the period) with yours among them
      const real = (b.calls.call!.settle.shards as unknown as { fills: string[] }[]).flatMap((x) => x.fills.map(BigInt)).filter((f) => f !== 0n);
      const period = [...real.slice(0, 20), mine[0]!, ...real.slice(20, 45), mine[1]!, ...real.slice(45), mine[2]!];
      const context = statementContext(ACCOUNTANT, PERIOD_ID);
      const w = acct.statement({ asset: UETH, period, context });
      say(`You: ${w.count} of the period's ${period.length} fills are yours. Proving their total…`);
      await warm();
      const { Noir } = await import("@noir-lang/noir_js");
      const { Barretenberg, UltraHonkBackend } = await import("@aztec/bb.js");
      const mod = (await circuits["../../circuits_v2/target/statement_v2.json"]!()) as { default: CompiledCircuit };
      const hexed = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(hexed) : v);
      const { witness } = await new Noir(mod.default).execute(Object.fromEntries(Object.entries(w.inputs).map(([k, v]) => [k, hexed(v)])) as never);
      const t = performance.now();
      const api = await Barretenberg.new({ threads: threads() });
      const { proof, publicInputs } = await new UltraHonkBackend(mod.default.bytecode, api).generateProof(witness, { verifierTarget: "evm" }).finally(() => api.destroy());
      say(`You: proof of ${proof.length.toLocaleString("en")} bytes in ${Math.round(performance.now() - t)} ms. Sent: the period, UETH, the total, the count, the accountant. Not sent: which fills, their sizes, prices or dates.`);
      const want = { context, asset: UETH, period: periodRoot(period) };
      const vk = bytes(b.keys.statement_v2!);
      const r = await checkStatement(vk, proof, publicInputs, want);
      for (const [l, ok] of r.lines) say(`Accountant: ${ok ? "✓" : "✗"} ${l}`);
      const ueth = (Number(r.total / (UNIT * 1000n)) / 1000).toLocaleString("en");
      say(r.ok ? `✓ Accountant: in December 2026 this client received at least ${ueth} UETH from ${r.count} fills.` : "✗ Accountant: refused.");
      const other = await checkStatement(vk, proof, publicInputs, { ...want, context: statementContext(ACCOUNTANT + 1n, PERIOD_ID) });
      say(other.ok ? "✗ Another accountant accepted it: it should not." : "✓ Shown to anyone else, the same statement is refused (bound to this accountant and period).");
    } catch (e) {
      say(`✗ ${(e as Error)?.message ?? e}`);
    }
  };
  return (
    <div className="verify-list">
      <div className="verify-row">
        <strong>December 2026: UETH received from fills</strong>
        <span>
          <button type="button" className="exit-link" onClick={() => void run()}>
            Prove and check
          </button>{" "}
          <small className="muted">statement_v2 · off chain, no contract</small>
        </span>
        {lines.map((l, i) => (
          <small key={i} className={l.startsWith("✗") ? "verify-bad" : "muted"}>
            {l}
          </small>
        ))}
      </div>
    </div>
  );
}

export default function V2Preview() {
  const [acct, setAcct] = useState<V2Account | null>(null);
  useEffect(() => {
    void ready().then(() => setAcct(demo().acct));
  }, []);
  const [staged, setStaged] = useState<{ name: string; w: Built } | null>(null);
  return (
    <main className="landing editorial-page">
      <SiteHeader />
      <section className="section-wrap stats-page">
        <p className="eyebrow orange">V2 PREVIEW / LOCAL ONLY</p>
        <h1>One shielded balance.</h1>
        <p className="muted">
          A demo account on the V2 SDK. Nothing here is deployed or touches a chain: each order is built, proven and verified in your browser, step
          by step (Proof Theater).
        </p>
        <h2>Your account on the local chain</h2>
        <p className="muted">
          The V2 app on a real V2 deployment (anvil): unlock with one signature, then everything is read from the chain. Proofs are made here; the
          keeper (bun scripts/keeper-v2.ts --every 300) appends, pins and settles.
        </p>
        <LiveAccount />
        <h2>Balance, every kind</h2>
        <table className="stats-table">
          <thead>
            <tr>
              <th>Kind</th>
              <th>Asset or market</th>
              <th>Amount</th>
              <th>Notes</th>
            </tr>
          </thead>
          <tbody>
            {(acct?.balances() ?? []).map((b) => (
              <tr key={`${b.kind}${b.asset}${b.aux}`}>
                <td>{b.kind === "Outcome" ? `Outcome ${b.aux === 0n ? "YES" : "NO"}` : b.kind}</td>
                <td>{b.asset === USDC ? "USDC" : b.asset === UETH ? "UETH" : `market ${b.asset}`}</td>
                <td>{String(b.amount)}</td>
                <td>{b.notes}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <h2>Sealed orders</h2>
        <div className="verify-list">
          {PRODUCTS.map((p) => (
            <div key={p.name} className="verify-row">
              <strong>{p.name}</strong>
              <span>
                <button type="button" className="exit-link" disabled={!acct} onClick={() => acct && setStaged({ name: p.name, w: p.build(acct) })}>
                  Prove it
                </button>
              </span>
              {staged?.name === p.name && <Theater key={staged.w.commitment.toString()} w={staged.w} />}
            </div>
          ))}
        </div>
        <h2>Proof of funds</h2>
        <p className="muted">
          Before an RFQ block, show the counterparty you can pay without showing your balance or which notes. The proof is bound to their session, so it
          cannot be shown to anyone else, and they check on chain that your notes are in the pool and unspent. It proves funds at that moment, not a
          reservation: the block's own lock at acceptance is what binds.
        </p>
        <FundsProof />
        <h2>Share with an accountant</h2>
        <p className="muted">
          A statement of what you received from fills in a period, without listing a single trade. Every settled call publishes its fill notes, so your
          accountant rebuilds the period's fills from the chain and checks that the proof's fills are among them and yours. It proves "at least": fills
          you leave out cannot be detected, so the full record stays the view-key grant.
        </p>
        <Statement />
        <h2>Call replay</h2>
        <p className="muted">
          A settled call, step by step: the sealed orders, the pinned price, the book, the clearing price and every fill, then checked against the call's
          real settlement proofs.
        </p>
        <CallReplay />
        <p className="muted">
          <strong>Any call, from the chain.</strong> The same replay of a call read from a V2 pool: what anyone sees. Its opened book stays sealed; its
          proofs are rebuilt from the chain and verified here.
        </p>
        <ChainReplay />
        <h2>Liquidation guard</h2>
        <p className="muted">
          How close each of your leveraged positions is to liquidation, its value and P&amp;L now, and an alert when one gets close. Worked out on your
          device from your own notes and the public price: nobody learns your position.
        </p>
        <LiquidationGuard />
        <h2>Claim links</h2>
        <p className="muted">
          Send USDC privately as a link. Whoever opens it claims a private note, into their own balance or straight to any wallet, even without an
          account. One claim only, and until then the sender can take it back.
        </p>
        <ClaimLinks />
        <h2>Shareable trade receipt</h2>
        <p className="muted">
          Prove one trade, such as "bought 0.1 UETH at $248 in call 7", as a card to post, without revealing your account, balance, other trades or even
          your slot in the call. Anyone can check it against the chain; it names the handle it was made for, so nobody else can claim it.
        </p>
        <TradeReceipt />
        <h2>Recurring orders</h2>
        <p className="muted">
          Set an order once for the next calls. Every order is sealed and proven now, each from its own note and bound to its call, and a keeper places
          each one in time. Nothing new on chain: the same pool, the same order proofs.
        </p>
        <RecurringOrders />
        <h2>Liquidations and funding</h2>
        <p className="muted">
          What anyone can see about leveraged positions without seeing one: where tickets would be liquidated and how many sit there, and what funding each
          side paid.
        </p>
        <RiskView />
        <h2>Read from the chain</h2>
        <p className="muted">
          The same checks on a live V2 pool instead of test data: each settled call read from the chain's events and the settle transaction, every shard
          rebuilt and verified here, which orders it left out, and the fills an accountant's statement is checked against.
        </p>
        <ReadFromChain />
        <h2>Settled calls: verify it yourself</h2>
        <p className="muted">
          Every V2 call settles in shards of 64 orders, one proof each. Each shard's public inputs are rebuilt from the call's settle data exactly as its
          desk builds them, and its proof is verified here with the circuit's published key (the same key the deployed verifier holds). These are the real
          test calls; on testnet and mainnet the same check reads the chain.
        </p>
        <VerifyCalls />
      </section>
      <SiteFooter />
    </main>
  );
}

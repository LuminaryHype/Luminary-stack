// Recurring orders for the V2 preview (local dev only, never built for production and never published): set a buy once
// for the next N calls; the panel plans the note split, proves all N sealed orders in this browser (each from its own
// note, each bound to its call), and shows what the keeper then holds and cannot do.
import { useState } from "react";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { blind, ownerPub, ready } from "@/shielded/protocol";
import { NOTE_KIND, noteV2 } from "@/shielded/v2/notes";
import { lockOf, recurringOrders, splitSteps } from "@/shielded/v2/recurring";
import type { OwnedNote } from "@/shielded/v2/sdk";
import { proverThreads } from "@/shielded/v2/theater";

const circuits = import.meta.glob("../../circuits_v2/target/order_validity_v2.json");
const SECRET = 4242n;
const USDC = 0x7e8n;
const UETH = 0xc9f9n;
const UNIT = 10n ** 12n;
const FIRST_CALL = 120n; // demo ids: the next scheduled calls (three a day)
const hexed = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(hexed) : v);
const short = (x: bigint) => "0x" + x.toString(16).padStart(64, "0").slice(0, 10) + "…";

export function RecurringOrders() {
  const [qty, setQty] = useState("0.1");
  const [limit, setLimit] = useState("2600");
  const [calls, setCalls] = useState(4);
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const q = BigInt(Math.round(Number(qty) * 1e6));
  const l = BigInt(Math.round(Number(limit) * 1e6));
  const lock = q > 0n && l > 0n ? (q * l * 101n) / 100n / 1_000_000n + 1n : 0n;
  const run = async () => {
    setBusy(true);
    const out: string[] = [];
    const say = (s: string) => {
      out.push(s);
      setLines([...out]);
    };
    try {
      await ready();
      const terms = { asset: UETH, unit: UNIT, quoteToken: USDC, quoteUnit: 1n, buy: true, qty: q, limitUsd: l, lock, minLock: [0n, 0n] as [bigint, bigint], salt: BigInt(Date.now()) };
      const need = lockOf(terms);
      // the demo account holds one note for all of it, as after a single shield
      const plan = splitSteps(need * BigInt(calls), need, calls);
      say(`1. One note of ${(Number(need * BigInt(calls)) / 1e6).toLocaleString("en")} USDC: an order spends a whole note, so ${plan.steps.length} private transfers to yourself cut it into ${calls} notes of ${(Number(need) / 1e6).toLocaleString("en")} USDC.`);
      const notes: OwnedNote[] = plan.notes.map((a, i) => ({ kind: "Asset", asset: USDC, amount: a, aux: 0n, blinding: blind(91n, BigInt(i)), label: 31n, leaf: i }));
      const leaves = notes.map((n) => noteV2(NOTE_KIND.Asset, n.asset, n.amount, 0n, ownerPub(SECRET), n.blinding, n.label));
      const upcoming = Array.from({ length: calls }, (_, k) => ({ id: FIRST_CALL + BigInt(k), context: 1_000_000n + FIRST_CALL + BigInt(k) }));
      const built = recurringOrders(SECRET, leaves, notes, upcoming, terms);
      say(`2. ${calls} sealed orders, one per call (calls ${FIRST_CALL}–${FIRST_CALL + BigInt(calls - 1)}), each from its own note and bound to its call. Proving them all now…`);
      const mod = (await circuits["../../circuits_v2/target/order_validity_v2.json"]!()) as { default: CompiledCircuit };
      const { Noir } = await import("@noir-lang/noir_js");
      const { Barretenberg, UltraHonkBackend } = await import("@aztec/bb.js");
      const api = await Barretenberg.new({ threads: proverThreads() });
      const t0 = performance.now();
      try {
        for (const [k, w] of built.entries()) {
          const t = performance.now();
          const { witness } = await new Noir(mod.default).execute(Object.fromEntries(Object.entries(w.inputs).map(([key, v]) => [key, hexed(v)])) as InputMap);
          await new UltraHonkBackend(mod.default.bytecode, api).generateProof(witness, { verifierTarget: "evm" });
          say(`   ✓ call ${upcoming[k]!.id}: order ${short(w.commitment)}, spends ${short(w.spent)} (${Math.round(performance.now() - t)} ms)`);
        }
      } finally {
        void api.destroy();
      }
      say(`   ${calls} orders proven in ${((performance.now() - t0) / 1000).toFixed(1)} s. Every commitment, nullifier and change note differs, so nothing in the proofs links them; the keeper, holding all of them, knows they belong together.`);
      say(`3. The keeper gets the ${calls} proofs (not what is in the orders) and places each before its call. It cannot open them, change the size or price, or move one to another call: on a local V2 chain, placing an order in the wrong call was refused.`);
      say(`4. Each call gives a fresh order, filled or not. One that is never placed leaves its note unspent and yours.`);
    } catch (e) {
      say(`✗ ${(e as Error)?.message ?? e}`);
    }
    setBusy(false);
  };
  return (
    <div className="verify-list">
      <div className="verify-row">
        <strong>Buy UETH in each of the next calls</strong>
        <span style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <label>
            Size <input value={qty} onChange={(e) => setQty(e.target.value)} style={{ width: 70 }} aria-label="size" /> UETH
          </label>
          <label>
            at most $<input value={limit} onChange={(e) => setLimit(e.target.value)} style={{ width: 80 }} aria-label="limit" />
          </label>
          <label>
            for <input type="number" min={2} max={12} value={calls} onChange={(e) => setCalls(Math.max(2, Math.min(12, Number(e.target.value) || 2)))} style={{ width: 56 }} aria-label="calls" /> calls
          </label>
          <button type="button" className="exit-link" disabled={busy || lock === 0n} onClick={() => void run()}>
            {busy ? "Proving…" : "Set it up"}
          </button>
          <small className="muted">locks {(Number(lock) / 1e6).toLocaleString("en")} USDC a call · order_validity_v2</small>
        </span>
        {lines.map((s, i) => (
          <small key={i} className={s.startsWith("✗") ? "verify-bad" : "muted"}>
            {s}
          </small>
        ))}
      </div>
    </div>
  );
}

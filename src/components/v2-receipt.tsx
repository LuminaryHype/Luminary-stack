// Shareable trade receipts for the V2 preview (local dev only, never built for production and never published): find
// the demo account's fills on a V2 pool (the local chain's recurring buyer), make a receipt for a handle (statement_v2,
// proven in this browser), download it as a card to post, and check any pasted receipt against the chain alone.
import { useState } from "react";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { AbiCoder, keccak256 } from "ethers";
import { FIELD, blind, hex, ownerPub, ready } from "@/shielded/protocol";
import { readSpotCall, settledCalls } from "@/shielded/v2/chain";
import { NOTE_KIND, noteV2 } from "@/shielded/v2/notes";
import { type Receipt, checkReceipt, receiptWitness } from "@/shielded/v2/receipt";
import { type OwnedNote, V2Account } from "@/shielded/v2/sdk";
import { proverThreads } from "@/shielded/v2/theater";

const manifests = import.meta.glob("../../contracts/deployments/*-v2.json", { eager: true, import: "default" }) as Record<string, Record<string, string>>;
const localPool = Object.entries(manifests).find(([k]) => k.endsWith("/31337-v2.json"))?.[1]?.PoolV2H ?? "";
const circuits = import.meta.glob("../../circuits_v2/target/statement_v2.json");
const keys = () => import("@/shielded/v2/preview-fixtures.json").then((m) => (m.default as unknown as { keys: Record<string, string> }).keys);
const bytes = (h: string) => new Uint8Array(h.slice(2).match(/../g)!.map((b) => parseInt(b, 16)));
const hexed = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(hexed) : v);
// the demo account: local-run.ts m2r's recurring buyer (its secret and order salts are the script's; anvil account 0 deposited)
const SECRET = 9701n;
const DEPLOYER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const QTY = 100_000n;

type Fill = { id: number; fills: bigint[]; note: OwnedNote; asset: bigint; pStar: bigint };

/** The receipt as a 1200×675 card, ready to post. Every text is escaped: the handle is typed by the user. */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function cardSvg(raw: { handle: string; side: string; amount: string; symbol: string; price: string; callId: number; block: number }) {
  const r = { ...raw, handle: esc(raw.handle), side: esc(raw.side), amount: esc(raw.amount), symbol: esc(raw.symbol), price: esc(raw.price) };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
<rect width="1200" height="675" fill="#07090b"/><rect x="40" y="40" width="1120" height="595" fill="none" stroke="#ffffff22"/>
<text x="90" y="120" font-family="Arial, sans-serif" font-size="22" letter-spacing="6" fill="#e8f1f5">LUMINARY</text>
<text x="90" y="175" font-family="monospace" font-size="18" letter-spacing="4" fill="#ff4c21">PRIVATE TRADE RECEIPT · V2</text>
<text x="90" y="300" font-family="Arial, sans-serif" font-size="64" fill="#e8f1f5">${r.handle} ${r.side}</text>
<text x="90" y="390" font-family="Arial, sans-serif" font-size="64" fill="#5fd39a">${r.amount} ${r.symbol} at ${r.price}</text>
<text x="90" y="460" font-family="monospace" font-size="22" fill="#8fa3af">in sealed call ${r.callId} · settled in block ${r.block}</text>
<text x="90" y="560" font-family="monospace" font-size="20" fill="#5fd39a">✓ zero-knowledge proof: checkable by anyone against the chain</text>
<text x="90" y="595" font-family="monospace" font-size="18" fill="#5f717c">no account, balance, other trade or order slot revealed</text>
</svg>`;
}

export function TradeReceipt() {
  const [rpc, setRpc] = useState("http://127.0.0.1:8545");
  const [pool, setPool] = useState(localPool);
  const [handle, setHandle] = useState("@luminary_tester");
  const [fills, setFills] = useState<Fill[] | null>(null);
  const [made, setMade] = useState<{ receipt: Receipt; card: string } | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const say = (out: string[], l: string) => {
    out.push(l);
    setLines([...out]);
  };

  const find = async () => {
    setBusy(true);
    const out: string[] = [];
    try {
      await ready();
      const chainId = BigInt(Number(await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }).then(async (r) => (await r.json()).result)));
      const abi = AbiCoder.defaultAbiCoder();
      const labels = Array.from({ length: 1200 }, (_, n) => {
        const l = BigInt(keccak256(abi.encode(["uint256", "address", "address", "uint256"], [chainId, pool, DEPLOYER, BigInt(n)]))) % FIELD;
        return l < 2n ? l + 2n : l;
      });
      const owner = ownerPub(SECRET);
      const mine: Fill[] = [];
      for (const s of await settledCalls(rpc, pool)) {
        const c = (await readSpotCall(rpc, pool, s.id))!;
        const all = c.shards.flatMap((x) => x.fills.map(BigInt));
        const [asset, unit] = [BigInt(c.header[0]!), BigInt(c.header[1]!)];
        const blinding = blind(blind(4242n, 1_000_000n + BigInt(s.id)), 0n);
        const label = labels.find((l) => all.includes(noteV2(NOTE_KIND.Asset, asset, QTY * unit, 0n, owner, blinding, l)));
        if (label !== undefined) mine.push({ id: s.id, fills: all, asset, pStar: c.pStar, note: { kind: "Asset", asset, amount: QTY * unit, aux: 0n, blinding, label, leaf: 0 } });
      }
      setFills(mine);
      say(out, mine.length ? `Your fills: ${mine.length} call${mine.length === 1 ? "" : "s"} on this pool. Pick one to make a receipt.` : "No fill of this account on this pool (run circuits_v2/local-run.ts m2r).");
    } catch (e) {
      say(out, `✗ ${(e as Error)?.message ?? e} (is the local chain running?)`);
    }
    setBusy(false);
  };

  const make = async (f: Fill) => {
    setBusy(true);
    setMade(null);
    const out: string[] = [];
    try {
      const w = receiptWitness(new V2Account(SECRET, [], [f.note]), { asset: f.asset, callFills: f.fills, callId: BigInt(f.id), handle });
      say(out, `Proving your receipt for call ${f.id} in this browser…`);
      const mod = (await circuits["../../circuits_v2/target/statement_v2.json"]!()) as { default: CompiledCircuit };
      const { Noir } = await import("@noir-lang/noir_js");
      const { Barretenberg, UltraHonkBackend } = await import("@aztec/bb.js");
      const { witness } = await new Noir(mod.default).execute(Object.fromEntries(Object.entries(w.inputs).map(([k, v]) => [k, hexed(v)])) as InputMap);
      const api = await Barretenberg.new({ threads: proverThreads() });
      const t = performance.now();
      const { proof, publicInputs } = await new UltraHonkBackend(mod.default.bytecode, api).generateProof(witness, { verifierTarget: "evm" }).finally(() => void api.destroy());
      const chainId = Number(await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }).then(async (r) => (await r.json()).result));
      const receipt: Receipt = { v: 1, chainId, pool, callId: f.id, asset: hex(f.asset), amount: w.total.toString(), count: w.count, handle, proof: "0x" + Array.from(proof, (b) => b.toString(16).padStart(2, "0")).join(""), inputs: publicInputs };
      say(out, `✓ Proven in ${Math.round(performance.now() - t)} ms. Checking it as a reader would, from the chain alone…`);
      const r = await checkReceipt(receipt, bytes((await keys()).statement_v2!), rpc);
      for (const [l, ok] of r.lines) say(out, `${ok ? "✓" : "✗"} ${l}`);
      const card = cardSvg({ handle: "@" + handle.replace(/^@/, ""), side: r.side, amount: (Number(w.total) / 1e18).toLocaleString("en"), symbol: "UETH", price: `$${(Number(r.pStar) / 1e6).toLocaleString("en")}`, callId: f.id, block: r.block });
      setMade({ receipt, card });
    } catch (e) {
      say(out, `✗ ${(e as Error)?.message ?? e}`);
    }
    setBusy(false);
  };

  const download = async () => {
    if (!made) return;
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(made.card);
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 675;
    canvas.getContext("2d")!.drawImage(img, 0, 0);
    const a = document.createElement("a");
    a.href = canvas.toDataURL("image/png");
    a.download = `luminary-receipt-call-${made.receipt.callId}.png`;
    a.click();
  };

  const checkPasted = async () => {
    const out: string[] = [];
    try {
      const r = await checkReceipt(JSON.parse(pasted) as Receipt, bytes((await keys()).statement_v2!), rpc);
      for (const [l, ok] of r.lines) say(out, `${ok ? "✓" : "✗"} ${l}`);
      say(out, r.ok ? `✓ Genuine: this account ${r.side} in that call at $${(Number(r.pStar) / 1e6).toLocaleString("en")}.` : "✗ Not genuine.");
    } catch (e) {
      say(out, `✗ ${(e as Error)?.message ?? e}`);
    }
  };

  return (
    <div className="verify-list">
      <div className="verify-row">
        <strong>Your fills, as a receipt anyone can check</strong>
        <span style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <input aria-label="Your handle" value={handle} onChange={(e) => setHandle(e.target.value)} style={{ width: 170 }} />
          <input aria-label="RPC URL" value={rpc} onChange={(e) => setRpc(e.target.value)} style={{ minWidth: 190 }} />
          <input aria-label="PoolV2 address" value={pool} onChange={(e) => setPool(e.target.value)} placeholder="PoolV2 address" style={{ minWidth: 320 }} />
          <button type="button" className="exit-link" disabled={busy || !pool} onClick={() => void find()}>
            Find my fills
          </button>
        </span>
        {fills && fills.length > 0 && (
          <span style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {fills.map((f) => (
              <button key={f.id} type="button" className="exit-link" disabled={busy} onClick={() => void make(f)}>
                Receipt for call {f.id} · p* ${(Number(f.pStar) / 1e6).toLocaleString("en")}
              </button>
            ))}
          </span>
        )}
        {lines.map((l, i) => (
          <small key={i} className={l.startsWith("✗") ? "verify-bad" : "muted"}>
            {l}
          </small>
        ))}
        {made && (
          <>
            <div style={{ maxWidth: 600, border: "1px solid #ffffff1c" }} dangerouslySetInnerHTML={{ __html: made.card.replace('width="1200" height="675"', 'width="100%"') }} />
            <span style={{ display: "flex", gap: 8 }}>
              <button type="button" className="exit-link" onClick={() => void download()}>
                Download the card (PNG)
              </button>
              <button type="button" className="exit-link" onClick={() => void navigator.clipboard.writeText(JSON.stringify(made.receipt))}>
                Copy the receipt (to post with it)
              </button>
            </span>
          </>
        )}
        <small className="muted">Check a receipt someone posted: paste it, and it is checked against the chain alone.</small>
        <textarea aria-label="Receipt to check" value={pasted} onChange={(e) => setPasted(e.target.value)} rows={3} style={{ width: "100%", fontFamily: "monospace", fontSize: 11 }} />
        <span>
          <button type="button" className="exit-link" disabled={!pasted.trim()} onClick={() => void checkPasted()}>
            Check this receipt
          </button>
        </span>
      </div>
    </div>
  );
}

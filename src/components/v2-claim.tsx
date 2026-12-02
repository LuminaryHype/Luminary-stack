// Claim links for the V2 preview (local dev only, never built for production and never published): make a link that
// sends USDC privately, and open one: opening the preview with #claim=… in the address shows what was sent and proves
// the claim (transact_v2) in this browser. The on-chain flow (send, claim from another account, one claim only, the
// sender taking a link back) runs on the local chain: circuits_v2/local-run.ts claim.
import { useEffect, useState } from "react";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { ownerPub, ready } from "@/shielded/protocol";
import { type ClaimLink, claimWitness, fromLink, linkNote, linkSecret, toLink } from "@/shielded/v2/claim";
import { proverThreads } from "@/shielded/v2/theater";

const circuits = import.meta.glob("../../circuits_v2/target/transact_v2.json");
const USDC = 0x7e8n;
const POOL = "0x0000000000000000000000000000000000000000"; // the preview has no pool: the link's own field, filled on chain
const hexed = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(hexed) : v);
const usdc = (x: bigint) => (Number(x) / 1e6).toLocaleString("en", { maximumFractionDigits: 2 });

export function ClaimLinks() {
  const [amount, setAmount] = useState("20");
  const [made, setMade] = useState("");
  const [opened, setOpened] = useState<ClaimLink | null>(null);
  const [pasted, setPasted] = useState("");
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (location.hash.startsWith("#claim=")) {
      try {
        setOpened(fromLink(location.href));
      } catch {}
    }
  }, []);

  const make = () => {
    const m = BigInt(Math.round(Number(amount) * 1e6));
    if (m <= 0n) return;
    const l: ClaimLink = { v: 1, chainId: 31337, pool: POOL, asset: USDC, amount: m, label: 31n, secret: linkSecret() };
    setMade(toLink(`${location.origin}/v2`, l));
  };

  const claim = async (l: ClaimLink, into: "balance" | "wallet") => {
    setBusy(true);
    const out: string[] = [];
    const say = (s: string) => {
      out.push(s);
      setLines([...out]);
    };
    try {
      await ready();
      // the pool's tree with the link's note in it (on chain the app reads it and finds the note's leaf)
      const leaves = [11n, 22n, linkNote(l), 33n];
      const w = claimWitness(l, leaves, 2, into === "balance" ? { owner: ownerPub(4242n) } : { address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" });
      say(into === "balance" ? "Claiming into your private balance: the link's note becomes a note only your key opens." : "Claiming straight to a wallet: no account needed, the USDC is released to the address.");
      const mod = (await circuits["../../circuits_v2/target/transact_v2.json"]!()) as { default: CompiledCircuit };
      const { Noir } = await import("@noir-lang/noir_js");
      const { Barretenberg, UltraHonkBackend } = await import("@aztec/bb.js");
      const { witness } = await new Noir(mod.default).execute(Object.fromEntries(Object.entries(w.inputs).map(([k, v]) => [k, hexed(v)])) as InputMap);
      const api = await Barretenberg.new({ threads: proverThreads() });
      const t = performance.now();
      const backend = new UltraHonkBackend(mod.default.bytecode, api);
      const proof = await backend.generateProof(witness, { verifierTarget: "evm" });
      const ok = await backend.verifyProof(proof, { verifierTarget: "evm" }).finally(() => void api.destroy());
      say(`${ok ? "✓" : "✗"} Claim proven in ${Math.round(performance.now() - t)} ms and ${ok ? "verified" : "NOT verified"}. It spends the link's note: once on chain, the link is dead for anyone else.`);
      say(`On the local V2 chain this ran for real: a link claimed from another account, a second claim refused, and a link its sender took back first.`);
    } catch (e) {
      say(`✗ ${(e as Error)?.message ?? e}`);
    }
    setBusy(false);
  };

  return (
    <div className="verify-list">
      {opened && (
        <div className="verify-row" style={{ border: "1px solid #5fd39a55", padding: 14 }}>
          <strong style={{ fontSize: 22 }}>You've been sent {usdc(opened.amount)} USDC, privately.</strong>
          <small className="muted">Nobody but you and the sender knows it. Claim it before anyone else who has this link does.</small>
          <span style={{ display: "flex", gap: 8 }}>
            <button type="button" className="exit-link" disabled={busy} onClick={() => void claim(opened, "balance")}>
              Claim into my private balance
            </button>
            <button type="button" className="exit-link" disabled={busy} onClick={() => void claim(opened, "wallet")}>
              Send it to my wallet
            </button>
          </span>
        </div>
      )}
      <div className="verify-row">
        <strong>Send USDC as a link</strong>
        <span style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <input aria-label="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} style={{ width: 90 }} /> USDC
          <button type="button" className="exit-link" onClick={make}>
            Make a link
          </button>
        </span>
        {made && (
          <>
            <code style={{ wordBreak: "break-all", fontSize: 11.5 }}>{made}</code>
            <small className="muted">
              The key is after the #: browsers never send it to a server. Anyone with this link can claim it, so share it only with who it is for; until
              they claim, you can take it back with the same key.
            </small>
            <span>
              <a className="exit-link" href={made} onClick={() => setTimeout(() => location.reload(), 0)}>
                Open it as the receiver would
              </a>
            </span>
          </>
        )}
        <small className="muted">Or paste a link you were sent:</small>
        <span style={{ display: "flex", gap: 8 }}>
          <input aria-label="Claim link" value={pasted} onChange={(e) => setPasted(e.target.value)} style={{ flex: 1, minWidth: 260 }} placeholder="https://…#claim=…" />
          <button
            type="button"
            className="exit-link"
            disabled={!pasted.trim()}
            onClick={() => {
              try {
                setOpened(fromLink(pasted));
                setLines([]);
              } catch (e) {
                setLines([`✗ ${(e as Error).message}`]);
              }
            }}
          >
            Open
          </button>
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

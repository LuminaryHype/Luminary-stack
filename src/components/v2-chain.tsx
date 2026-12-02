// "Read from the chain" for the V2 preview (local dev only, never built for production and never published): the V2 chain
// readers (src/shielded/v2/chain.ts) against a running V2 deployment, by default the local chain circuits_v2/local-run.ts
// fills. Every settled spot call read from events and calldata, each shard rebuilt and verified in this browser, its
// fairness from the chain's own exclusion mask, the key tied to the deployed verifier, and a statement period root.
import { useState } from "react";
import { JsonRpcProvider } from "ethers";
import { ready } from "@/shielded/protocol";
import { keyInCode } from "@/shielded/verify-clearing";
import { periodFillsFromChain, readSpotCall, settledCalls } from "@/shielded/v2/chain";
import { verifyShard } from "@/shielded/v2/verify";

// a local deployment's manifest, when one exists (contracts/deployments/<chain>-v2.json, git-ignored for anvil)
const manifests = import.meta.glob("../../contracts/deployments/*-v2.json", { eager: true, import: "default" }) as Record<string, Record<string, string>>;
const local = Object.entries(manifests).find(([k]) => k.endsWith("/31337-v2.json"))?.[1];
const bundle = () => import("@/shielded/v2/preview-fixtures.json").then((m) => m.default as unknown as { keys: Record<string, string> });
const bytes = (hex: string) => new Uint8Array(hex.slice(2).match(/../g)!.map((b) => parseInt(b, 16)));

export function ReadFromChain() {
  const [rpc, setRpc] = useState("http://127.0.0.1:8545");
  const [pool, setPool] = useState(local?.PoolV2H ?? "");
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    const out: string[] = [];
    const say = (l: string) => {
      out.push(l);
      setLines([...out]);
    };
    try {
      await ready();
      const vk = bytes((await bundle()).keys.auction_clear_v2!);
      const calls = await settledCalls(rpc, pool);
      say(`${calls.length} settled spot call${calls.length === 1 ? "" : "s"} on this pool, read from its CallSettled events`);
      let keyChecked = false;
      for (const s of calls) {
        const c = await readSpotCall(rpc, pool, s.id);
        if (!c) {
          say(`✗ call ${s.id}: could not be read back`);
          continue;
        }
        const orders = c.list.filter((x) => BigInt(x) !== 0n).length;
        say(`Call ${s.id} (block ${c.block}): ${orders} sealed orders from its events; the settle transaction decoded; the pinned prices read at the block before`);
        for (const [k, inputs] of c.inputs.entries()) {
          const t = performance.now();
          const ok = await verifyShard(vk, bytes(c.proofs[k]!), inputs);
          say(`${ok ? "✓" : "✗"} shard ${k + 1} of ${c.inputs.length}: ${inputs.length} inputs rebuilt from the chain, proof ${ok ? "verifies" : "does NOT verify"} (${Math.round(performance.now() - t)} ms)`);
        }
        say(`  p* $${(Number(c.pStar) / 1e6).toLocaleString("en")}, ${(Number(c.volume) / 1e6).toLocaleString("en")} UETH crossed · Fairness: ${c.fairness.summary}`);
        if (!keyChecked) {
          const code = await new JsonRpcProvider(rpc, undefined, { staticNetwork: true }).getCode(c.verifier);
          say(`${keyInCode(vk, code) ? "✓" : "✗"} the key used is in the bytecode deployed at the pool's clearVerifier (${c.verifier.slice(0, 10)}…)`);
          keyChecked = true;
        }
      }
      if (calls.length) {
        const p = await periodFillsFromChain(rpc, pool, 0);
        say(`Statement period set (every call so far): ${p.fills.length} fill notes, root ${p.root.toString(16).slice(0, 14)}…: an accountant rebuilds this to check a statement`);
      }
    } catch (e) {
      say(`✗ ${(e as Error)?.message ?? e} (is the local chain running? circuits_v2/local-run.ts deploys and fills it)`);
    }
    setBusy(false);
  };
  return (
    <div className="verify-list">
      <div className="verify-row">
        <strong>A V2 pool on chain</strong>
        <span style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <input aria-label="RPC URL" value={rpc} onChange={(e) => setRpc(e.target.value)} style={{ minWidth: 220 }} />
          <input aria-label="PoolV2 address" value={pool} onChange={(e) => setPool(e.target.value)} placeholder="PoolV2 address" style={{ minWidth: 340 }} />
          <button type="button" className="exit-link" disabled={busy || !pool} onClick={() => void run()}>
            {busy ? "Reading…" : "Read and verify"}
          </button>
        </span>
        {!local && <small className="muted">No local deployment found: run the local chain and circuits_v2/local-run.ts, or paste a pool address.</small>}
        {lines.map((l, i) => (
          <small key={i} className={l.startsWith("✗") ? "verify-bad" : "muted"}>
            {l}
          </small>
        ))}
      </div>
    </div>
  );
}

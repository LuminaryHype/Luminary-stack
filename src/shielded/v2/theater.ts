// Proof Theater (V2): proves one of the SDK's witnesses step by step, timing each, and says in plain words what the proof
// shows and what it hides. The public and hidden lists come from the compiled circuit's own interface (its ABI), so they
// cannot drift from the circuit; the plain-words claims are written per circuit below.
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import type { Inputs } from "./sdk";

/** What each V2 order circuit proves, in the order a reader would ask. */
export const CLAIMS: Record<string, string[]> = {
  order_validity_v2: [
    "You own a note in the pool (it sits in the tree, and only your key can spend it).",
    "The note holds enough to lock this order; the change comes back to you as a new note.",
    "The order is sealed exactly as committed: side, size, limit and lock cannot change after it rests.",
    "It meets the market's minimum, and its deposit is in the approved set when screening asks.",
  ],
  outcome_order: [
    "You own the note you spend: quote for a buy, shares of that side for a sell.",
    "It holds enough for the order's lock, and the change comes back to you.",
    "Side (YES or NO), direction, size and limit are bound into the sealed order; none is revealed.",
    "The order meets the market's minimum.",
  ],
  square_order: [
    "You own the note you spend: quote for a mint, Square Notes for a redemption.",
    "It holds the amount you lock, and the change comes back to you.",
    "Mint or redeem, amount and limit are bound into the sealed order; which one stays private.",
  ],
  ticket_order: [
    "You own the margin note you spend, and it covers the ticket's margin.",
    "Direction, size, limit and margin are bound into the sealed order.",
    "The margin meets the market's minimum; the change comes back to you.",
    "The proof is bound to the sealed copies it is placed with: nobody can resend it with others.",
  ],
  tier_claim: [
    "Your tier key is in this epoch's staking root with at least the tier you claim.",
    "Which staker you are, and which leaf is yours, stays hidden.",
    "You claim at most once this epoch (the nullifier), and the perk goes to your own shielded account.",
  ],
};

export type Step = "witness" | "solve" | "prove" | "verify";
export interface StepUpdate {
  step: Step;
  status: "running" | "done" | "failed";
  ms?: number;
  detail?: string;
}

export interface Act {
  says: { name: string; value: string }[]; // public inputs, as the chain sees them
  hides: string[]; // private input names: their values never leave this device
  proofBytes: number;
  ms: Record<Step, number>;
  verified: boolean;
  threads: number;
}

/** Proving threads: as many cores as the page may use, up to 16 (measured: 16 proves an outcome order 3.6× faster than
 *  one, 8 about 3×). More than one needs SharedArrayBuffer, so a cross-origin isolated page (COOP + COEP). */
export const proverThreads = () =>
  typeof crossOriginIsolated !== "undefined" && crossOriginIsolated ? Math.max(1, Math.min(navigator.hardwareConcurrency || 1, 16)) : 1;

interface AbiParam {
  name: string;
  visibility: "public" | "private";
}

const shortValue = (v: Inputs[string]) => {
  const one = (x: bigint | boolean) => (typeof x === "boolean" ? String(x) : x < 1_000_000_000n ? String(x) : `0x${x.toString(16).padStart(64, "0").slice(0, 10)}…`);
  return Array.isArray(v) ? `[${(v as (bigint | bigint[])[]).map((x) => (Array.isArray(x) ? `[${x.length} values]` : one(x))).join(", ")}]` : one(v);
};
const toInput = (v: Inputs[string]): InputMap[string] =>
  typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? (v.map((x) => toInput(x)) as InputMap[string]) : (v as InputMap[string]);

/** The public and hidden halves of a witness, by the circuit's ABI. */
export function split(circuit: CompiledCircuit, inputs: Inputs) {
  const params = (circuit.abi as unknown as { parameters: AbiParam[] }).parameters;
  return {
    says: params.filter((p) => p.visibility === "public").map((p) => ({ name: p.name, value: shortValue(inputs[p.name]!) })),
    hides: params.filter((p) => p.visibility === "private").map((p) => p.name),
  };
}

/** Solves, proves (UltraHonk, the on-chain verifiers' EVM target) and verifies a witness, reporting each step. */
export async function perform(circuit: CompiledCircuit, inputs: Inputs, onStep: (u: StepUpdate) => void, threads = 1): Promise<Act> {
  const ms = { witness: 0, solve: 0, prove: 0, verify: 0 } as Record<Step, number>;
  const time = async <T,>(step: Step, f: () => Promise<T>, detail?: (r: T) => string) => {
    onStep({ step, status: "running" });
    const t = performance.now();
    try {
      const r = await f();
      ms[step] = Math.round(performance.now() - t);
      onStep({ step, status: "done", ms: ms[step], detail: detail?.(r) });
      return r;
    } catch (e) {
      onStep({ step, status: "failed", detail: (e as Error)?.message ?? String(e) });
      throw e;
    }
  };
  const { Noir } = await import("@noir-lang/noir_js");
  const { Barretenberg, UltraHonkBackend } = await import("@aztec/bb.js");
  const named = await time("witness", async () => Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, toInput(v)])) as InputMap, (m) => `${Object.keys(m).length} inputs`);
  const { witness } = await time("solve", () => new Noir(circuit).execute(named), () => "every constraint holds");
  const api = await Barretenberg.new({ threads });
  try {
    const backend = new UltraHonkBackend(circuit.bytecode, api);
    const proof = await time("prove", () => backend.generateProof(witness, { verifierTarget: "evm" }), (p) => `${p.proof.length.toLocaleString("en")} bytes on ${threads} thread${threads > 1 ? "s" : ""}`);
    const verified = await time("verify", () => backend.verifyProof(proof, { verifierTarget: "evm" }), (ok) => (ok ? "accepted" : "REFUSED"));
    return { ...split(circuit, inputs), proofBytes: proof.proof.length, ms, verified, threads };
  } finally {
    void api.destroy(); // releases its worker threads (not awaited: in Node it can wait on idle workers indefinitely)
  }
}

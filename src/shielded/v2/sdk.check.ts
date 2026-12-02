// bun src/shielded/v2/sdk.check.ts: one V2 account holding asset, margin, Square and outcome notes; every SDK builder's
// witness runs through its compiled circuit (circuits_v2/target, `nargo compile --workspace` in WSL first), and a
// tampered witness is refused. Also the one balance across kinds.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Noir, type CompiledCircuit, type InputMap } from "@noir-lang/noir_js";
import { ownerPub, ready } from "../protocol";
import { NOTE_KIND, noteV2 } from "./notes";
import { type Inputs, type OwnedNote, V2Account } from "./sdk";
import { tierKey } from "./tiers";

await ready();
const USDC = 0x7e8n;
const UETH = 0xc9f9n;
const UNIT = 10n ** 12n;
const SECRET = 4242n;
const owner = ownerPub(SECRET);

const mine: OwnedNote[] = [
  { kind: "Asset", asset: USDC, amount: 500_000_000n, aux: 0n, blinding: 11n, label: 31n, leaf: 1 },
  { kind: "Asset", asset: UETH, amount: 2_000_000n * UNIT, aux: 0n, blinding: 12n, label: 32n, leaf: 2 },
  { kind: "Margin", asset: USDC, amount: 900_000_000n, aux: 0n, blinding: 13n, label: 33n, leaf: 4 },
  { kind: "Outcome", asset: 7n, amount: 40n, aux: 0n, blinding: 14n, label: 34n, leaf: 5 },
  { kind: "Square", asset: 6n, amount: 3_000_000n, aux: 0n, blinding: 15n, label: 35n, leaf: 6 },
];
const leaves = Array<bigint>(7).fill(0n);
leaves[0] = 123n; // someone else's notes around ours
leaves[3] = 456n;
for (const n of mine) leaves[n.leaf] = noteV2(NOTE_KIND[n.kind], n.asset, n.amount, n.aux, owner, n.blinding, n.label);
const acct = new V2Account(SECRET, leaves, mine);

// one balance
const b = acct.balances();
assert.equal(b.length, 5);
assert.equal(b.find((x) => x.kind === "Margin")!.amount, 900_000_000n);

const toInput = (v: Inputs[string]): InputMap[string] =>
  typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? (v.map((x) => "0x" + x.toString(16)) as InputMap[string]) : (v as InputMap[string]);
const circuits = new Map<string, Noir>();
async function runs(circuit: string, inputs: Inputs) {
  if (!circuits.has(circuit)) circuits.set(circuit, new Noir(JSON.parse(readFileSync(`circuits_v2/target/${circuit}.json`, "utf8")) as CompiledCircuit));
  try {
    await circuits.get(circuit)!.execute(Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, toInput(v)])) as InputMap);
    return true;
  } catch {
    return false;
  }
}

const built = [
  acct.spotOrder({ asset: UETH, unit: UNIT, quoteToken: USDC, quoteUnit: 1n, buy: true, qty: 1_000_000n, limitUsd: 2_000_000_000n, lock: 250_000_000n, salt: 901n, minLock: [20_000n, 25_000_000n] }),
  acct.spotOrder({ asset: UETH, unit: UNIT, quoteToken: USDC, quoteUnit: 1n, buy: false, qty: 500_000n, lock: 500_000n, salt: 902n, minLock: [20_000n, 25_000_000n] }),
  acct.outcomeOrder({ market: 7n, side: 1, buy: true, qty: 40n, limitUsd: 400_000n, lock: 20_000_000n, salt: 903n, quoteToken: USDC, quoteUnit: 1n, minAmount: [10_000_000n, 1n] }),
  acct.outcomeOrder({ market: 7n, side: 0, buy: false, qty: 25n, limitUsd: 550_000n, lock: 25n, salt: 904n, quoteToken: USDC, quoteUnit: 1n, minAmount: [10_000_000n, 1n] }),
  acct.squareOrder({ market: 6n, mint: true, amount: 300_000_000n, limit: 61_000_000_000n, salt: 905n, quoteToken: USDC, quoteUnit: 1n, minAmount: [25_000_000n, 1000n] }),
  acct.squareOrder({ market: 6n, mint: false, amount: 1_000_000n, limit: 59_000_000_000n, salt: 906n, quoteToken: USDC, quoteUnit: 1n, minAmount: [25_000_000n, 1000n] }),
  acct.ticketOpen({ market: 3n, long: true, qty: 100_000n, limitUsd: 61_000_000_000n, margin: 200_000_000n, salt: 907n, quoteToken: USDC, quoteUnit: 1n, minMargin: 10_000_000n }),
  acct.tierClaim({ epoch: 2930n, entries: [{ key: tierKey(1n), tier: 2 }, { key: acct.tierKey(), tier: 3 }], minTier: 2, amount: 5_000_000n, quoteToken: USDC, quoteUnit: 1n, blinding: 77n }),
];
for (const w of built) {
  assert.ok(await runs(w.circuit, w.inputs), `${w.circuit}: the SDK's witness satisfies the circuit`);
  // a commitment the SDK did not derive is refused
  const key = w.circuit === "tier_claim" ? "perk" : "commitment";
  assert.equal(await runs(w.circuit, { ...w.inputs, [key]: (w.inputs[key] as bigint) + 1n }), false, `${w.circuit}: a changed output is refused`);
}
assert.throws(() => acct.outcomeOrder({ market: 7n, side: 1, buy: false, qty: 1n, lock: 1n, salt: 1n, quoteToken: USDC, quoteUnit: 1n, minAmount: [1n, 1n] }), /no Outcome note/);
console.log(`sdk.check: ok (${built.length} witnesses across spot, outcome, Square, tickets and tier perks satisfy their circuits)`);
process.exit(0);

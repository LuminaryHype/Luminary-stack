// bun src/shielded/v2/funds.check.ts: Proof of funds on a real UltraHonk proof. A V2 account with two USDC notes (500 and
// 300) proves "at least 750 USDC" to one counterparty's session; that counterparty's checks all pass with the circuit's
// key. Shown to another session, asked for more than the floor, on an unknown root, after a note is spent, or with a
// changed floor, it is refused; a floor above the notes cannot be proven; and the balance and notes stay hidden.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { hex, ownerPub, ready, rootOf } from "../protocol";
import { checkFunds, fundsContext, fundsPublic } from "./funds";
import { NOTE_KIND, noteV2 } from "./notes";
import { type OwnedNote, V2Account } from "./sdk";
import { split } from "./theater";

await ready();
const SECRET = 4242n;
const USDC = 0x7e8n;
const notes: OwnedNote[] = [
  { kind: "Asset", asset: USDC, amount: 500_000_000n, aux: 0n, blinding: 11n, label: 31n, leaf: 0 },
  { kind: "Asset", asset: 0xc9f9n, amount: 9n, aux: 0n, blinding: 12n, label: 32n, leaf: 1 },
  { kind: "Asset", asset: USDC, amount: 300_000_000n, aux: 0n, blinding: 16n, label: 36n, leaf: 2 },
];
const leaves = notes.map((n) => noteV2(NOTE_KIND[n.kind], n.asset, n.amount, n.aux, ownerPub(SECRET), n.blinding, n.label));
const acct = new V2Account(SECRET, leaves, notes);
const context = fundsContext(777n, 12n);
const w = acct.fundsFloor({ kind: "Asset", asset: USDC, floor: 750_000_000n, context, salt: 5n });
assert.throws(() => acct.fundsFloor({ kind: "Asset", asset: USDC, floor: 800_000_001n, context, salt: 5n }), /less than/);

const circuit = JSON.parse(readFileSync("circuits_v2/target/funds_floor.json", "utf8")) as CompiledCircuit;
const toInput = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(toInput) : v);
const named = Object.fromEntries(Object.entries(w.inputs).map(([k, v]) => [k, toInput(v)])) as InputMap;
const { witness } = await new Noir(circuit).execute(named);
const backend = new UltraHonkBackend(circuit.bytecode, await Barretenberg.new({ threads: 8 }));
const { proof, publicInputs } = await backend.generateProof(witness, { verifierTarget: "evm" });
const vk = new Uint8Array(readFileSync("circuits_v2/target/funds_floor/vk"));

// the public inputs say exactly: the root, the asset, the floor, two nullifiers and the session; never the balance
const p = fundsPublic(publicInputs);
assert.equal(p.root, rootOf(leaves));
assert.equal(p.floor, 750_000_000n);
assert.equal(p.context, context);
const hidden = split(circuit, w.inputs).hides;
for (const h of ["secret", "amounts", "indexes", "paths", "labels"]) assert.ok(hidden.includes(h), `${h} is hidden`);

const spentSet = new Set<bigint>();
const chain = { knownRoot: async (r: bigint) => r === rootOf(leaves), spent: async (n: bigint) => spentSet.has(n) };
const want = { context, kind: NOTE_KIND.Asset, asset: USDC, floor: 750_000_000n };
const run = (o: Partial<typeof want> = {}, inputs = publicInputs, c = chain) => checkFunds(vk, proof, inputs, { ...want, ...o }, c);

const good = await run();
assert.ok(good.ok, good.lines.filter(([, ok]) => !ok).map(([l]) => l).join("; "));
assert.equal((await run({ floor: 500_000_000n })).ok, true, "a lower ask is covered");
assert.equal((await run({ context: fundsContext(778n, 12n) })).ok, false, "another session refuses it");
assert.equal((await run({ floor: 750_000_001n })).ok, false, "more than the floor is refused");
assert.equal((await run({ asset: 0xc9f9n })).ok, false, "another asset is refused");
assert.equal((await run({}, publicInputs, { ...chain, knownRoot: async () => false })).ok, false, "an unknown root is refused");
spentSet.add(p.spent[1]);
assert.equal((await run()).ok, false, "a spent note is refused");
spentSet.clear();
const raised = [...publicInputs];
raised[3] = hex(800_000_000n);
const forged = await run({ floor: 800_000_000n }, raised);
assert.equal(forged.ok, false, "a raised floor breaks the proof");
assert.equal(forged.lines[0]![1], false);
console.log(`funds.check (v2): ok (≥ 750 USDC proven from two notes, ${proof.length} bytes; session, asset, floor, root and spent checks refuse every misuse)`);
process.exit(0);

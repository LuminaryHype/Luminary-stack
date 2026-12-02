// bun src/shielded/v2/statement.check.ts: a statement for an accountant on a real UltraHonk proof. The period set is a
// real settled call's fills (contracts/test/v2/fixtures/call.json) with this account's own fills among them: three UETH
// fills and one USDC fill. The UETH statement says 3 fills and their exact total, and the accountant's checks pass; it is
// refused for another accountant, another asset or another period, and with a raised total. A USDC fill never counts
// towards UETH, no amount or position in the set is public, and more than 8 fills asks to split the period.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { blind, hex, ownerPub, ready } from "../protocol";
import { NOTE_KIND, noteV2 } from "./notes";
import { type OwnedNote, V2Account } from "./sdk";
import { checkStatement, periodRoot, statementContext, statementPublic } from "./statement";
import { split } from "./theater";

await ready();
const SECRET = 4242n;
const UETH = 0xc9f9n;
const USDC = 0x7e8n;
const UNIT = 10n ** 12n;
const fill = (asset: bigint, amount: bigint, salt: bigint): OwnedNote => ({ kind: "Asset", asset, amount, aux: 0n, blinding: blind(salt, 0n), label: 31n, leaf: 0 });
const notes = [fill(UETH, 3_000_000n * UNIT, 11n), fill(UETH, 1_500_000n * UNIT, 12n), fill(USDC, 4_200_000_000n, 13n), fill(UETH, 500_000n * UNIT, 14n)];
const acct = new V2Account(SECRET, [], notes);
const mine = notes.map((n) => noteV2(NOTE_KIND.Asset, n.asset, n.amount, 0n, ownerPub(SECRET), n.blinding, n.label));

const real: bigint[] = (JSON.parse(readFileSync("contracts/test/v2/fixtures/call.json", "utf8")).shards as { fills: string[] }[]).flatMap((s) => s.fills.map(BigInt)).filter((f) => f !== 0n);
const period = [...real.slice(0, 20), mine[0]!, ...real.slice(20, 45), mine[1]!, mine[2]!, ...real.slice(45), mine[3]!];
const context = statementContext(9001n, 202612n);
const w = acct.statement({ asset: UETH, period, context });
assert.equal(w.count, 3, "three UETH fills, the USDC one left to its own statement");
assert.equal(w.total, 5_000_000n * UNIT);

const circuit = JSON.parse(readFileSync("circuits_v2/target/statement_v2.json", "utf8")) as CompiledCircuit;
const toInput = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(toInput) : v);
const { witness } = await new Noir(circuit).execute(Object.fromEntries(Object.entries(w.inputs).map(([k, v]) => [k, toInput(v)])) as InputMap);
const backend = new UltraHonkBackend(circuit.bytecode, await Barretenberg.new({ threads: 8 }));
const { proof, publicInputs } = await backend.generateProof(witness, { verifierTarget: "evm" });
const vk = new Uint8Array(readFileSync("circuits_v2/target/statement_v2/vk"));

const p = statementPublic(publicInputs);
assert.deepEqual([p.asset, p.total, p.count], [UETH, 5_000_000n * UNIT, 3]);
const hidden = split(circuit, w.inputs).hides;
for (const h of ["secret", "amounts", "indexes", "paths", "labels", "blindings"]) assert.ok(hidden.includes(h), `${h} is hidden`);

const want = { context, asset: UETH, period: periodRoot(period) };
const good = await checkStatement(vk, proof, publicInputs, want);
assert.ok(good.ok, good.lines.filter(([, ok]) => !ok).map(([l]) => l).join("; "));
assert.equal(good.total, 5_000_000n * UNIT);
assert.equal((await checkStatement(vk, proof, publicInputs, { ...want, context: statementContext(9002n, 202612n) })).ok, false, "another accountant");
assert.equal((await checkStatement(vk, proof, publicInputs, { ...want, asset: USDC })).ok, false, "another asset");
assert.equal((await checkStatement(vk, proof, publicInputs, { ...want, period: periodRoot(real) })).ok, false, "another period");
const raised = [...publicInputs];
raised[2] = hex(6_000_000n * UNIT);
assert.equal((await checkStatement(vk, proof, raised, want)).lines[0]![1], false, "a raised total breaks the proof");

const many = new V2Account(SECRET, [], Array.from({ length: 9 }, (_, i) => fill(UETH, 1n, 100n + BigInt(i))));
const manyFills = Array.from({ length: 9 }, (_, i) => noteV2(NOTE_KIND.Asset, UETH, 1n, 0n, ownerPub(SECRET), blind(100n + BigInt(i), 0n), 31n));
assert.throws(() => many.statement({ asset: UETH, period: manyFills, context }), /split the period/);
console.log(`statement.check (v2): ok (3 UETH fills = 5 UETH among ${period.length} real fills, ${proof.length} bytes; accountant, asset, period and total checks refuse every misuse)`);
process.exit(0);

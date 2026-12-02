// bun src/shielded/v2/theater.check.ts: Proof Theater on a real V2 outcome order. Every step runs and is timed, a real
// UltraHonk proof is produced and verified, the public and hidden lists match the circuit's interface (the secret and
// the order's side are hidden; the order commitment and nullifier are public), and every V2 order circuit has its
// plain-words claims.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit } from "@noir-lang/noir_js";
import { ownerPub, ready } from "../protocol";
import { NOTE_KIND, noteV2 } from "./notes";
import { V2Account, type OwnedNote } from "./sdk";
import { CLAIMS, perform, type StepUpdate } from "./theater";

await ready();
const SECRET = 4242n;
const note: OwnedNote = { kind: "Margin", asset: 0x7e8n, amount: 900_000_000n, aux: 0n, blinding: 13n, label: 33n, leaf: 0 };
const acct = new V2Account(SECRET, [noteV2(NOTE_KIND.Margin, note.asset, note.amount, 0n, ownerPub(SECRET), note.blinding, note.label)], [note]);
const w = acct.outcomeOrder({ market: 7n, side: 1, buy: true, qty: 40n, limitUsd: 400_000n, lock: 20_000_000n, salt: 903n, quoteToken: 0x7e8n, quoteUnit: 1n, minAmount: [10_000_000n, 1n] });
const circuit = JSON.parse(readFileSync(`circuits_v2/target/${w.circuit}.json`, "utf8")) as CompiledCircuit;

const seen: StepUpdate[] = [];
const act = await perform(circuit, w.inputs, (u) => seen.push(u), 8);
assert.deepEqual(seen.filter((u) => u.status === "done").map((u) => u.step), ["witness", "solve", "prove", "verify"]);
assert.ok(act.verified, "the proof verifies");
assert.ok(act.proofBytes > 1000);
assert.ok(act.hides.includes("secret") && act.hides.includes("side") && act.hides.includes("limit"), "secret, side and limit are hidden");
assert.ok(act.says.some((s) => s.name === "commitment") && act.says.some((s) => s.name === "spent"), "the commitment and nullifier are public");
assert.ok(!act.says.some((s) => s.name === "secret"));
for (const c of ["order_validity_v2", "outcome_order", "square_order", "ticket_order", "tier_claim"]) assert.ok(CLAIMS[c]!.length >= 3, `${c} has its claims`);
console.log(`theater.check: ok (outcome order proven in ${act.ms.prove} ms, ${act.proofBytes} bytes, ${act.says.length} public / ${act.hides.length} hidden)`);
process.exit(0);

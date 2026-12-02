// bun src/shielded/v2/recurring.check.ts: recurring orders. Four calls from one 100 USDC note are refused until it is
// split; the split plan cuts it into four 25s in three transfers; four orders from four notes are four different
// sealed orders (nullifiers, commitments and change notes all distinct), each bound to its own call's context, with the
// same public terms; and every one of them satisfies order_validity_v2 (its witness runs through the compiled circuit).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { ownerPub, ready } from "../protocol";
import { NOTE_KIND, noteV2 } from "./notes";
import { type RecurringTerms, lockOf, recurringOrders, splitSteps } from "./recurring";
import type { OwnedNote } from "./sdk";

await ready();
const SECRET = 5150n;
const USDC = 0x7e8n;
const UETH = 0xc9f9n;
const t: RecurringTerms = { asset: UETH, unit: 10n ** 12n, quoteToken: USDC, quoteUnit: 1n, buy: true, qty: 9_000n, limitUsd: 2_600_000_000n, lock: 25_000_000n, minLock: [0n, 25_000_000n], salt: 77n };
const calls = [11n, 12n, 13n, 14n].map((id) => ({ id, context: 9_000n + id }));
const note = (amount: bigint, blinding: bigint, leaf: number): OwnedNote => ({ kind: "Asset", asset: USDC, amount, aux: 0n, blinding, label: 41n, leaf });
const leavesOf = (ns: OwnedNote[]) => ns.map((n) => noteV2(NOTE_KIND.Asset, n.asset, n.amount, 0n, ownerPub(SECRET), n.blinding, n.label));

// one 100 USDC note cannot place four orders: each order spends a whole note
const one = [note(100_000_000n, 1n, 0)];
assert.throws(() => recurringOrders(SECRET, leavesOf(one), one, calls, t), /4 calls need 4 notes/);
// the split plan: three transfers, four notes of 25
const plan = splitSteps(100_000_000n, lockOf(t), 4);
assert.equal(plan.steps.length, 3);
assert.deepEqual(plan.notes, [25_000_000n, 25_000_000n, 25_000_000n, 25_000_000n]);
assert.throws(() => splitSteps(99_999_999n, lockOf(t), 4), /cannot hold 4 orders/);

// four notes: four distinct sealed orders, one per call
const four = plan.notes.map((a, i) => note(a, 10n + BigInt(i), i));
const leaves = leavesOf(four);
const orders = recurringOrders(SECRET, leaves, four, calls, t);
assert.equal(orders.length, 4);
for (const k of ["spent", "commitment", "change"] as const) assert.equal(new Set(orders.map((o) => o[k])).size, 4, `${k} differs order to order`);
assert.deepEqual(orders.map((o) => o.inputs.context), calls.map((c) => c.context), "each bound to its own call");
assert.ok(orders.every((o) => o.inputs.qty === t.qty && o.inputs.limit_usd === t.limitUsd && o.inputs.lock === t.lock), "same terms in every call");
assert.throws(() => recurringOrders(SECRET, leaves, four, [calls[0]!, calls[0]!], t), /one order per call/);

// each witness satisfies the circuit
const circuit = JSON.parse(readFileSync("circuits_v2/target/order_validity_v2.json", "utf8")) as CompiledCircuit;
const toInput = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(toInput) : v);
for (const o of orders) await new Noir(circuit).execute(Object.fromEntries(Object.entries(o.inputs).map(([k, v]) => [k, toInput(v)])) as InputMap);
console.log("recurring.check (v2): ok (one note refused for four calls; split into four 25s in three transfers; four distinct sealed orders, each bound to its call, all satisfying order_validity_v2)");
process.exit(0);

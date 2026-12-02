// bun src/shielded/verify-rfq.check.ts: "Verify it yourself" for RFQ blocks against a real rfq_cross proof. A block is
// settled by the operator's own code (settle.ts settleRfq) and proved with bb.js; the inputs rebuilt from the block's
// storage and the settle calldata (rfqInputs, as RfqDesk._inputs) must equal the proof's own public inputs word for
// word, the proof must verify in the browser's verifier, and a changed reference or outcome must not.
import assert from "node:assert/strict";
import type { CompiledCircuit } from "@noir-lang/noir_js";
import rfqCross from "./circuits/rfq_cross.json" with { type: "json" };
import { PLAIN, hex, ready } from "./protocol";
import { prove } from "./prove";
import { settleRfq, type OrderOpening, type PinnedAuction } from "./settle";
import { rfqInputs, verifyProof, type RfqSource } from "./verify-clearing";

const U = 1_000_000n;
const a: PinnedAuction = { asset: 0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4en, unit: 10n ** 12n, quote: 0xf96e4e97e2bbecec392733b49fa42490ec5f3420n, quoteUnit: 1n, refUsd: 250n * U, capBps: 500n, quoteUsd: U, feeBps: 5n, feeOwner: 424242n };
const block = (buy: boolean): OrderOpening => ({
  owner: buy ? 11n : 12n, salt: buy ? 1n : 2n, buy, qty: 10n * U, hasLimit: buy, limitUsd: buy ? 260n * U : 0n, roll: false, rollsLeft: 0,
  lock: buy ? 3000n * U : 10n * U, label: buy ? 101n : 102n, terms: { ...PLAIN, rfq: 424242n }, viewPub: "0x02" + "11".repeat(32),
});

await ready();
const r = settleRfq(a, [block(true), block(false)], 9n);
const { proof, publicInputs } = await prove(rfqCross as unknown as CompiledCircuit, r.inputs as never, 4);
const addr = (x: bigint) => "0x" + x.toString(16).padStart(40, "0");
const source: RfqSource = {
  asset: addr(a.asset), assetUnit: a.unit, quote: addr(a.quote), quoteUnit: a.quoteUnit, refUsd: a.refUsd, quoteUsd: a.quoteUsd, feeBps: a.feeBps,
  crossedQty: r.crossedQty, list: r.inputs.commitments.map(hex), fills: r.onchain.fills.map(hex), residuals: r.onchain.residuals.map(hex),
  feeOwner: hex(a.feeOwner), feeNote: hex(r.onchain.feeNote),
};
const inputs = rfqInputs(source);
assert.deepEqual(inputs, publicInputs.map((x) => "0x" + BigInt(x).toString(16).padStart(64, "0")), "rebuilt inputs equal the proof's own");
const ok = await verifyProof("rfq_cross", proof, inputs);
assert.ok(ok.ok, "the browser's verifier accepts the real RFQ proof");
assert.equal((await verifyProof("rfq_cross", proof, rfqInputs({ ...source, refUsd: source.refUsd + 1n }))).ok, false, "a changed reference fails");
assert.equal((await verifyProof("rfq_cross", proof, rfqInputs({ ...source, crossedQty: 0n }))).ok, false, "a changed outcome fails");
console.log(`verify-rfq.check: ok (16 inputs rebuilt, a real RFQ proof verified in ${ok.ms} ms)`);
process.exit(0);

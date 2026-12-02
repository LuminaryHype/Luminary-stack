// bun src/shielded/verify-clearing.check.ts: the browser's "Verify it yourself" against a real auction_clear proof (the
// AuctionFlow fixture, verified on the EVM by AuctionFlow.t.sol). The inputs rebuilt from the clearing calldata and the
// pool's storage must equal, word for word, the inputs the proof was made for; bb.js must accept the proof with them and
// refuse it with a changed clearing price; and the key check must notice a verifier missing a word of the key.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { clearingInputs, keyInCode, leftOutSlots, verifyClearing, type ClearingSource } from "./verify-clearing";

const fx = JSON.parse(readFileSync("contracts/test/fixtures/flow.json", "utf8"));
const raw = readFileSync("contracts/test/fixtures/flow_settle/public_inputs");
const expected = Array.from({ length: raw.length / 32 }, (_, i) => "0x" + raw.subarray(i * 32, i * 32 + 32).toString("hex"));
const proof = "0x" + readFileSync("contracts/test/fixtures/flow_settle/proof").toString("hex");

// the auction's pinned storage, as AuctionFlow.t.sol set it (inputs 0–7 are those storage reads)
const n = (i: number) => BigInt(expected[i]!);
const source: ClearingSource = {
  asset: "0x" + expected[0]!.slice(26),
  assetUnit: n(1),
  quote: "0x" + expected[2]!.slice(26),
  quoteUnit: n(3),
  refUsd: n(4),
  capBps: n(5),
  quoteUsd: n(6),
  feeBps: n(7),
  // the rest from the settlement's own data: the placed orders, the clearing calldata, the fee owner
  list: fx.placements.map((p: { commitment: string }) => p.commitment),
  feeOwner: fx.feeOwner,
  clearing: { pStar: BigInt(fx.pStar), crossedQty: BigInt(fx.crossedQty), fills: fx.fills, residuals: fx.residuals, rolls: fx.rolls, feeNote: fx.feeNote, roll: true, excluded: 0n },
};
const inputs = clearingInputs(source);
assert.equal(inputs.length, 13 + 4 * 64);
assert.deepEqual(inputs, expected, "rebuilt inputs equal the proof's");

const check = await verifyClearing(proof, inputs);
assert.ok(check.ok, "bb.js verifies the real proof");
const tampered = [...inputs];
tampered[8] = "0x" + (BigInt(tampered[8]!) + 1n).toString(16).padStart(64, "0");
assert.equal((await verifyClearing(proof, tampered)).ok, false, "a changed p* fails");
// an excluded slot proves as empty
assert.equal(clearingInputs({ ...source, clearing: { ...source.clearing, excluded: 2n } })[11], "0x" + "0".repeat(64));

// fairness watch: left-out slots are the excluded bits that hold an order
assert.deepEqual(leftOutSlots(source.list, 0n), []);
assert.deepEqual(leftOutSlots(source.list, 0b101n), [0, 2]);
assert.deepEqual(leftOutSlots([...source.list, "0x" + "0".repeat(64)], 1n << 3n), [], "an empty slot is not an order");

// the key check: a code that pushes every key word passes; drop one and it fails
const vk = new Uint8Array(96);
vk[31] = 0x13;
vk.fill(0xab, 32, 64);
vk.fill(0x00, 64, 96);
const push = (w: string) => (w === "" ? "5f" : (0x5f + w.length / 2).toString(16) + w);
assert.ok(keyInCode(vk, "0x" + push("13") + push("ab".repeat(32)) + push("")));
assert.equal(keyInCode(vk, "0x" + push("13") + push("")), false);
// a key word hidden inside another push's data is not a constant
assert.equal(keyInCode(vk, "0x" + push("13") + push("") + "7f" + "00" + push("ab".repeat(32)).slice(0, 62)), false);
// two curve-point words pushed in the wrong order fail
const vk2 = new Uint8Array(64);
vk2.fill(0xab, 0, 32);
vk2.fill(0xcd, 32, 64);
assert.ok(keyInCode(vk2, "0x" + push("ab".repeat(32)) + push("cd".repeat(32))));
assert.equal(keyInCode(vk2, "0x" + push("cd".repeat(32)) + push("ab".repeat(32))), false);
console.log(`verify-clearing.check: ok (269 inputs rebuilt, proof verified in ${check.ms} ms, key ${check.vkHash.slice(0, 10)}…)`);
process.exit(0); // bb.js keeps its worker alive

// bun src/shielded/v2/receipt.check.ts [rpc]: a shareable trade receipt on a live V2 deployment (the local chain after
// circuits_v2/local-run.ts m2r). The recurring buyer's fill in its last call is found, a receipt for @luminary_tester is
// proven (statement_v2, real UltraHonk), and a reader holding only the receipt and the chain accepts it: "bought 0.1 UETH
// at p*". Under another handle, claimed for another call, or with a raised amount, the same proof is refused.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { AbiCoder, JsonRpcProvider, keccak256 } from "ethers";
import { FIELD, blind, hex, ownerPub, ready } from "../protocol";
import { readSpotCall, settledCalls } from "./chain";
import { NOTE_KIND, noteV2 } from "./notes";
import { type Receipt, checkReceipt, receiptWitness } from "./receipt";
import { type OwnedNote, V2Account } from "./sdk";

await ready();
const RPC = process.argv[2] ?? "http://127.0.0.1:8545";
const provider = new JsonRpcProvider(RPC);
const chainId = (await provider.getNetwork()).chainId;
const D = JSON.parse(readFileSync(`contracts/deployments/${chainId}-v2.json`, "utf8")) as Record<string, string>;
const vk = new Uint8Array(readFileSync("circuits_v2/target/statement_v2/vk"));
const DEPLOYER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // anvil account 0, who made every local deposit

// the recurring buyer of local-run.ts m2r: its secret, and each order's salt from its call id
const SECRET = 9701n;
const owner = ownerPub(SECRET);
const QTY = 100_000n;
const abi = AbiCoder.defaultAbiCoder();
const labelOf = (nonce: bigint) => {
  const l = BigInt(keccak256(abi.encode(["uint256", "address", "address", "uint256"], [chainId, D.PoolV2H, DEPLOYER, nonce]))) % FIELD;
  return l < 2n ? l + 2n : l;
};
const labels = Array.from({ length: 1200 }, (_, n) => labelOf(BigInt(n)));

let found: { id: number; fills: bigint[]; note: OwnedNote; asset: bigint } | undefined;
for (const s of (await settledCalls(RPC, D.PoolV2H!)).reverse()) {
  const c = (await readSpotCall(RPC, D.PoolV2H!, s.id))!;
  const fills = c.shards.flatMap((x) => x.fills.map(BigInt));
  const asset = BigInt(c.header[0]!);
  const unit = BigInt(c.header[1]!);
  const blinding = blind(blind(4242n, 1_000_000n + BigInt(s.id)), 0n);
  for (const label of labels) {
    const note = noteV2(NOTE_KIND.Asset, asset, QTY * unit, 0n, owner, blinding, label);
    if (fills.includes(note)) {
      found = { id: s.id, fills, asset, note: { kind: "Asset", asset, amount: QTY * unit, aux: 0n, blinding, label, leaf: 0 } };
      break;
    }
  }
  if (found) break;
}
assert.ok(found, "no recurring buy on this chain: run circuits_v2/local-run.ts m2r first");

// the buyer makes a receipt for its handle
const HANDLE = "@luminary_tester";
const w = receiptWitness(new V2Account(SECRET, [], [found.note]), { asset: found.asset, callFills: found.fills, callId: BigInt(found.id), handle: HANDLE });
const circuit = JSON.parse(readFileSync("circuits_v2/target/statement_v2.json", "utf8")) as CompiledCircuit;
const toInput = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(toInput) : v);
const { witness } = await new Noir(circuit).execute(Object.fromEntries(Object.entries(w.inputs).map(([k, v]) => [k, toInput(v)])) as InputMap);
const api = await Barretenberg.new({ threads: 8 });
const { proof, publicInputs } = await new UltraHonkBackend(circuit.bytecode, api).generateProof(witness, { verifierTarget: "evm" });
const receipt: Receipt = { v: 1, chainId: Number(chainId), pool: D.PoolV2H!, callId: found.id, asset: hex(found.asset), amount: w.total.toString(), count: w.count, handle: HANDLE, proof: "0x" + Buffer.from(proof).toString("hex"), inputs: publicInputs };

// a reader with only the receipt and the chain
const r = await checkReceipt(receipt, vk, RPC);
assert.ok(r.ok, r.lines.filter(([, ok]) => !ok).map(([l]) => l).join("; "));
assert.equal(r.side, "bought");
assert.equal(JSON.stringify(receipt).includes(owner.toString(16)), false, "the receipt carries no owner key");
const refused = async (x: Receipt, why: string) => assert.equal((await checkReceipt(x, vk, RPC)).ok, false, why);
await refused({ ...receipt, handle: "@someone_else" }, "another handle");
await refused({ ...receipt, callId: found.id === 0 ? 1 : found.id - 1 }, "another call");
await refused({ ...receipt, amount: (w.total * 2n).toString() }, "a raised amount");
console.log(`receipt.check (v2): ok (${HANDLE} ${r.side} ${Number(w.total) / 1e18} UETH at $${Number(r.pStar) / 1e6} in call ${found.id}, checked from the chain alone; refused for another handle, call or amount)`);
void api.destroy();
process.exit(0);

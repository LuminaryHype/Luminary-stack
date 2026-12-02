// bun src/shielded/v2/chain.check.ts [rpc]: the V2 chain readers against a live V2 deployment (a local chain after
// circuits_v2/local-run.ts, later the testnet). For every spot call PoolV2H settled: its sealed slots read from events,
// the pinned values read at the block before, every shard's public inputs rebuilt and each shard proof verified with
// auction_clear_v2's key, which is in the bytecode deployed at the pool's clearVerifier; a changed fill fails; the
// fairness line comes from the chain's own exclusion mask; and the period set of fills gives one root.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JsonRpcProvider } from "ethers";
import { ready } from "../protocol";
import { keyInCode } from "../verify-clearing";
import { periodFillsFromChain, readSpotCall, settledCalls } from "./chain";
import { verifyShard } from "./verify";

await ready();
const RPC = process.argv[2] ?? "http://127.0.0.1:8545";
const chainId = (await new JsonRpcProvider(RPC).getNetwork()).chainId;
const D = JSON.parse(readFileSync(`contracts/deployments/${chainId}-v2.json`, "utf8")) as Record<string, string>;
const vk = new Uint8Array(readFileSync("circuits_v2/target/auction_clear_v2/vk"));

const calls = await settledCalls(RPC, D.PoolV2H!, D.deployBlock ? Number(D.deployBlock) : 0);
assert.ok(calls.length > 0, "no settled spot call on this chain: run circuits_v2/local-run.ts first");
let checkedKey = false;
for (const s of calls) {
  const c = (await readSpotCall(RPC, D.PoolV2H!, s.id))!;
  assert.ok(c, `call ${s.id}: read back`);
  assert.equal(c.inputs.length, c.proofs.length, `call ${s.id}: one proof a shard`);
  for (const [k, inputs] of c.inputs.entries()) assert.ok(await verifyShard(vk, Buffer.from(c.proofs[k]!.slice(2), "hex"), inputs), `call ${s.id}: shard ${k} verifies with inputs rebuilt from the chain`);
  const bad = [...c.inputs[0]!];
  bad[10 + 64] = "0x" + (BigInt(bad[10 + 64]!) ^ 1n).toString(16).padStart(64, "0");
  assert.equal(await verifyShard(vk, Buffer.from(c.proofs[0]!.slice(2), "hex"), bad), false, `call ${s.id}: a changed fill fails`);
  if (!checkedKey) {
    const code = await new JsonRpcProvider(RPC).getCode(c.verifier);
    assert.ok(keyInCode(vk, code), "the key is in the bytecode deployed at the pool's clearVerifier");
    checkedKey = true;
  }
  const orders = c.list.filter((x) => BigInt(x) !== 0n).length;
  assert.equal(c.fairness.orders, orders);
  console.log(`  call ${s.id}: ${orders} sealed orders read from events, ${c.inputs.length} shards rebuilt and verified, p* $${Number(c.pStar) / 1e6}, ${Number(c.volume) / 1e6} crossed; fairness: ${c.fairness.summary}`);
}
const period = await periodFillsFromChain(RPC, D.PoolV2H!, 0);
assert.equal(period.calls, calls.length);
assert.ok(period.fills.length > 0 && period.root !== 0n);
console.log(`  period set: ${period.fills.length} fill notes from ${period.calls} settled call(s), root ${period.root.toString(16).slice(0, 12)}…`);
console.log(`chain.check (v2): ok (${calls.length} settled call(s) on chain ${chainId}, every shard rebuilt from the chain and verified; the key is the deployed verifier's)`);
process.exit(0);

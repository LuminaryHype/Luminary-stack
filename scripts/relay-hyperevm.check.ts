// bun --env-file=.env.local scripts/relay-hyperevm.check.ts: V2 private perps, stage P3, on HyperEVM mainnet. A real
// transact_v2 proof (a private transfer of zero value between two fresh dummy notes: it spends nothing and moves
// nothing, but is a full V2 proof the pool verifies) is made here and sent by the V2 relayer on HyperEVM, through the
// same code as /api/v2/relay with net "hyperevm". A V2 proof needs ~3.9M gas, more than HyperEVM's 3M small blocks:
// it can only land in a big block, which the relayer's address uses. Prints the block, its gas limit and the cost.
// Then a perps call that is not allowed (TicketDesk's owner-only schedule) and an unknown target are refused unsent.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { AbiCoder, Contract, Interface, ZeroAddress, formatEther } from "ethers";
import { hex, nullifier, ownerPub, ready } from "../src/shielded/protocol";
import { HYPEREVM } from "../src/shielded/v2/hyperevm";
import { NOTE_KIND, noteV2 } from "../src/shielded/v2/notes";
import { transactContext } from "../src/shielded/v2/claim";
import {
  RELAYABLE,
  relayFromEnv,
  relayTarget,
  relayV2,
  TARGETS,
} from "../src/server/luminary/v2/relay";

await ready();
// the relayer's own key when there is one; for this test only, the V2 deployer's (big blocks on) when there is not
if (!process.env["V2_HYPEREVM_RELAYER_KEY"]) {
  const keys = readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8").split(
    /\r?\n/,
  );
  const pick = (n: string) =>
    keys
      .find((l) => l.startsWith(n + "="))
      ?.slice(n.length + 1)
      .trim();
  process.env["V2_HYPEREVM_RELAYER_KEY"] =
    pick("V2_HYPEREVM_RELAYER_KEY") ?? pick("V2_TINY_PRIVATE_KEY");
}
const d = relayFromEnv("hyperevm");
if (!d) throw new Error("no HyperEVM relayer key");
const big = (await d.rpc.send("eth_usingBigBlocks", [d.relayer.address])) as boolean;
console.log(
  `relayer ${d.relayer.address}: big blocks ${big ? "on" : "OFF"}, ${formatEther(await d.rpc.getBalance(d.relayer.address))} HYPE`,
);
assert.ok(big, "the HyperEVM relayer needs big blocks on (scripts/hypercore-big-blocks.ts)");

const pool = new Contract(HYPEREVM.PoolV2H, ["function root() view returns (bytes32)"], d.rpc);
const root = BigInt(await pool.getFunction("root")());
const rand = () =>
  BigInt(
    hex(BigInt("0x" + Buffer.from(crypto.getRandomValues(new Uint8Array(31))).toString("hex"))),
  );
const secret = rand();
const label = rand();
const owner = ownerPub(secret);
const asset = BigInt(HYPEREVM.usdc);
const inB = [rand(), rand()];
const outB = [rand(), rand()];
const ins = inB.map((b) => noteV2(NOTE_KIND.Asset, asset, 0n, 0n, owner, b, label));
const spent = ins.map((c) => nullifier(secret, c, 0n));
const outputs = outB.map((b) => noteV2(NOTE_KIND.Asset, asset, 0n, 0n, owner, b, label));
const zeros = Array<bigint>(20).fill(0n);
const inputs = {
  secret,
  label,
  in_amounts: [0n, 0n],
  in_blindings: inB,
  in_indexes: [0n, 0n],
  in_paths: [zeros, zeros],
  out_owners: [owner, owner],
  out_amounts: [0n, 0n],
  out_blindings: outB,
  asp_index: 0n,
  asp_path: zeros,
  root,
  asp_root: 0n,
  spent,
  outputs,
  kind: NOTE_KIND.Asset,
  asset,
  released: 0n,
  fee: 0n,
  context: transactContext(HYPEREVM.chainId, HYPEREVM.PoolV2H, ZeroAddress),
  public_label: 0n,
};
const c = JSON.parse(
  readFileSync("circuits_v2/target/transact_v2.json", "utf8"),
) as CompiledCircuit;
const toInput = (v: unknown): unknown =>
  typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(toInput) : v;
const t0 = Date.now();
const { witness } = await new Noir(c).execute(
  Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, toInput(v)])) as InputMap,
);
const proof = (
  await new UltraHonkBackend(c.bytecode, await Barretenberg.new({ threads: 8 })).generateProof(
    witness,
    { verifierTarget: "evm" },
  )
).proof;
console.log(`proved transact_v2 in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

const t = {
  root: hex(root),
  aspRoot: hex(0n),
  nullifiers: spent.map(hex),
  outputs: outputs.map(hex),
  kind: NOTE_KIND.Asset,
  asset: HYPEREVM.usdc,
  released: 0n,
  fee: 0n,
  to: ZeroAddress,
  relayer: ZeroAddress,
};
const data = RELAYABLE.encodeFunctionData("transact", [
  t,
  proof,
  AbiCoder.defaultAbiCoder().encode(["bytes[]"], [[]]),
]);

// refused before anything is sent: a call the relayer does not send, and a contract it does not send to
assert.throws(() =>
  relayTarget(
    TARGETS.hyperevm,
    HYPEREVM.TicketDesk,
    new Interface(["function schedule(uint32,uint64)"]).encodeFunctionData("schedule", [1, 0]),
  ),
);
assert.throws(() => relayTarget(TARGETS.hyperevm, HYPEREVM.CoreDesk, data));
assert.equal(relayTarget(TARGETS.hyperevm, HYPEREVM.PoolV2H, data), "transact");

const before = await d.rpc.getBalance(d.relayer.address);
const t1 = Date.now();
const { tx } = await relayV2(d, data, HYPEREVM.PoolV2H);
const r = (await d.rpc.waitForTransaction(tx, 1, 120_000))!; // the public RPC's nodes can lag a moment
const block = (await d.rpc.getBlock(r.blockNumber))!;
console.log(
  JSON.stringify({
    tx,
    status: r.status,
    block: r.blockNumber,
    blockGasLimit: block.gasLimit.toString(),
    gasUsed: r.gasUsed.toString(),
    seconds: Math.round((Date.now() - t1) / 1000),
    costHype: formatEther(before - (await d.rpc.getBalance(d.relayer.address))),
  }),
);
assert.equal(r.status, 1);
assert.ok(r.gasUsed > 3_000_000n && block.gasLimit > 3_000_000n, "landed in a big block");
const again = await relayV2(d, data, HYPEREVM.PoolV2H);
assert.equal(again.tx, tx, "the same call again answers with its first transaction");
console.log("relay-hyperevm.check: ok (a V2 proof relayed on HyperEVM in a big block)");
process.exit(0);

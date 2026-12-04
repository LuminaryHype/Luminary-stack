// bun scripts/backup.check.ts [rpc]: the post-quantum backup on the local chain with real proofs. An account deposits 30
// USDC, backs up, then splits it (a private transfer to itself, spending that note), and backs up again. The first backup
// now reports its note as spent since; the second shows 30 USDC unspent in two notes; another account cannot open either.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import {
  Contract,
  HDNodeWallet,
  Interface,
  JsonRpcProvider,
  Mnemonic,
  NonceManager,
  Wallet,
  getAddress,
} from "ethers";
import { KEY_MESSAGE, keysFromSignature } from "../src/shielded/crypto";
import { hex, nullifier, ready } from "../src/shielded/protocol";
import { V2LiveAccount } from "../src/shielded/v2/account";
import { checkBackup, makeBackup, openBackup } from "../src/shielded/v2/backup";
import { appendQueued } from "../src/shielded/v2/keeper";

await ready();
const RPC = process.argv[2] ?? "http://127.0.0.1:8545";
const provider = new JsonRpcProvider(RPC, undefined, { pollingInterval: 200, staticNetwork: true });
if (Number((await provider.getNetwork()).chainId) !== 31337) throw new Error("local chain only");
const D = JSON.parse(readFileSync("contracts/deployments/31337-v2.json", "utf8")) as Record<
  string,
  string
>;
const POOL = D.PoolV2H!;
const USDC = getAddress(D.usdc!);
const deployer = new NonceManager(
  HDNodeWallet.fromMnemonic(
    Mnemonic.fromPhrase("test test test test test test test test test test test junk"),
    "m/44'/60'/0'/0/0",
  ).connect(provider),
);
const user = Wallet.createRandom().connect(provider);
const sender = new NonceManager(user);
const api = await Barretenberg.new({ threads: 8 });
const compiled: Record<string, CompiledCircuit> = {};
const toInput = (v: unknown): unknown =>
  typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(toInput) : v;
const prove = async (circuit: string, inputs: Record<string, unknown>) => {
  const path =
    circuit === "tree_update"
      ? "circuits/target/tree_update.json"
      : `circuits_v2/target/${circuit}.json`;
  compiled[path] ??= JSON.parse(readFileSync(path, "utf8")) as CompiledCircuit;
  const c = compiled[path]!;
  const { witness } = await new Noir(c).execute(
    Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, toInput(v)])) as InputMap,
  );
  return (
    await new UltraHonkBackend(c.bytecode, api).generateProof(witness, { verifierTarget: "evm" })
  ).proof;
};
const fromWallet =
  (w: NonceManager) =>
  async (to: string, data: string, value = 0n) => {
    const r = await (await w.sendTransaction({ to, data, value })).wait();
    if (r?.status !== 1) throw new Error("reverted");
    return r.hash;
  };
await fromWallet(deployer)(
  USDC,
  new Interface(["function transfer(address,uint256) returns (bool)"]).encodeFunctionData(
    "transfer",
    [user.address, 30_000_000n],
  ),
);
await fromWallet(deployer)(user.address, "0x", 10n ** 18n);
const keys = keysFromSignature(await user.signMessage(KEY_MESSAGE));
const open = () =>
  new V2LiveAccount(keys, user.address, {
    rpcUrl: RPC,
    chainId: 31337,
    pool: POOL,
    send: fromWallet(sender),
    prove,
    operatorViewPub: keys.viewPub,
  }).sync();
const keeper = { rpcUrl: RPC, pool: POOL, send: fromWallet(deployer), prove };
const pool = new Contract(POOL, ["function spent(bytes32) view returns (bool)"], provider);
const spentOf = async (b: Awaited<ReturnType<typeof openBackup>>) => {
  const s = new Set<string>();
  for (const n of b.notes)
    if (
      await pool.getFunction("spent")(
        hex(nullifier(keys.secret, BigInt(n.commitment), BigInt(n.index))),
      )
    )
      s.add(n.commitment);
  return s;
};

let A = await open();
await A.deposit(BigInt(USDC), 30_000_000n);
await appendQueued(keeper);
A = await open();
const first = await makeBackup(A, 31337, POOL);

await A.split(BigInt(USDC), 10_000_000n);
await appendQueued(keeper);
A = await open();
const second = await makeBackup(A, 31337, POOL);

const b1 = await openBackup(A, first);
const s1 = await spentOf(b1);
const r1 = checkBackup(b1, A.leaves, (n) => s1.has(n.commitment));
assert.equal(b1.notes.length, 1);
assert.deepEqual(
  [r1.found, r1.spentSince, r1.missing.length],
  [1, 1, 0],
  "the first backup's note is on chain and spent since",
);
const b2 = await openBackup(A, second);
const s2 = await spentOf(b2);
const r2 = checkBackup(b2, A.leaves, (n) => s2.has(n.commitment));
assert.equal(r2.found, 2);
assert.equal(r2.spentSince, 0);
assert.equal(r2.unspent[`0:${BigInt(USDC)}`], 30_000_000n, "30 USDC unspent in the second backup");
const stranger = keysFromSignature(await Wallet.createRandom().signMessage(KEY_MESSAGE));
const B = new V2LiveAccount(stranger, user.address, {
  rpcUrl: RPC,
  chainId: 31337,
  pool: POOL,
  send: fromWallet(sender),
  prove,
  operatorViewPub: stranger.viewPub,
});
await assert.rejects(openBackup(B, second), /another account/);
console.log(
  "backup.check (local chain): ok (first backup: its note spent since; second: 30 USDC unspent in 2 notes; another account cannot open it)",
);
process.exit(0);

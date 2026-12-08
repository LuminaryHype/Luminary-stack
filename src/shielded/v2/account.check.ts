// bun src/shielded/v2/account.check.ts [rpc]: M12 stage 1 on a live V2 deployment (the local chain). Two wallets sign the
// account message (anvil's dev accounts 0 and 1); each gets a V2 account read only from the chain. A deposits 50 tUSDC; a
// keeper appends; A sends 20 privately to B's shielded address; B, from the chain alone, finds a 20 note sealed to it,
// withdraws it to its wallet; A keeps 30, then takes it back with the emergency exit (ragequit: no association proof,
// straight to the depositing wallet). Real proofs (bb.js), real transactions; balances exact at every step.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { HDNodeWallet, JsonRpcProvider, Mnemonic, NonceManager } from "ethers";
import { KEY_MESSAGE, keysFromSignature, shieldedAddress } from "../crypto";
import { ready } from "../protocol";
import { V2LiveAccount } from "./account";
import { appendQueued } from "./keeper";

await ready();
const RPC = process.argv[2] ?? "http://127.0.0.1:8545";
const provider = new JsonRpcProvider(RPC, undefined, { pollingInterval: 100 });
const chainId = Number((await provider.getNetwork()).chainId);
if (chainId !== 31337) throw new Error("uses anvil's public dev accounts: local chains only");
const D = JSON.parse(readFileSync(`contracts/deployments/${chainId}-v2.json`, "utf8")) as Record<string, string>;
const ANVIL = Mnemonic.fromPhrase("test test test test test test test test test test test junk");
const wallets = [0, 1].map((i) => HDNodeWallet.fromMnemonic(ANVIL, `m/44'/60'/0'/0/${i}`).connect(provider));
const signers = wallets.map((w) => new NonceManager(w));

const api = await Barretenberg.new({ threads: 8 });
const compiled: Record<string, CompiledCircuit> = {};
const toInput = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(toInput) : v);
const prove = async (circuit: string, inputs: Record<string, unknown>) => {
  const path = circuit === "tree_update" ? "circuits/target/tree_update.json" : `circuits_v2/target/${circuit}.json`;
  compiled[path] ??= JSON.parse(readFileSync(path, "utf8")) as CompiledCircuit;
  const c = compiled[path]!;
  const { witness } = await new Noir(c).execute(Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, toInput(v)])) as InputMap);
  return (await new UltraHonkBackend(c.bytecode, api).generateProof(witness, { verifierTarget: "evm" })).proof;
};
const sender = (i: number) => async (to: string, data: string, value = 0n) => {
  const r = await (await signers[i]!.sendTransaction({ to, data, value })).wait();
  if (r?.status !== 1) throw new Error("reverted");
  return r.hash;
};
const deps = (i: number) => ({ rpcUrl: RPC, chainId, pool: D.PoolV2H!, send: sender(i), prove, operatorViewPub: "" }); // no orders here
const open = async (i: number) => new V2LiveAccount(keysFromSignature(await wallets[i]!.signMessage(KEY_MESSAGE)), await wallets[i]!.getAddress(), deps(i)).sync();
const keeper = () => appendQueued({ rpcUrl: RPC, pool: D.PoolV2H!, send: sender(0), prove });
const USDC = BigInt(D.usdc!);
const U = 1_000_000n;

let A = await open(0);
let B = await open(1);
const [a0, b0] = [A.balance(USDC).spendable, B.balance(USDC).spendable];
const usdc = (addr: string) => provider.call({ to: D.usdc!, data: "0x70a08231" + addr.slice(2).toLowerCase().padStart(64, "0") }).then(BigInt);
const wallet1 = await usdc(B.wallet);

await A.deposit(USDC, 50n * U);
A = await A.sync();
assert.equal(A.balance(USDC).waiting, 50n * U, "the deposit waits for the next append");
assert.ok((await keeper()) >= 1);
A = await A.sync();
assert.equal(A.balance(USDC).spendable - a0, 50n * U, "A: +50 spendable after the append");

await A.transfer(USDC, 20n * U, shieldedAddress(B.keys));
await keeper();
[A, B] = [await A.sync(), await B.sync()];
assert.equal(B.balance(USDC).spendable - b0, 20n * U, "B found the 20 sealed to it, from the chain alone");
assert.equal(A.balance(USDC).spendable - a0, 30n * U, "A keeps 30");
assert.ok(!B.exits().some((e) => e.label === [...A.depositors.keys()].at(-1)), "B cannot exit A's deposit: a ragequit would pay A");

await B.withdraw(USDC, 20n * U, B.wallet);
await keeper();
B = await B.sync();
assert.equal(B.balance(USDC).spendable, b0, "B's 20 left the pool");
assert.equal((await usdc(B.wallet)) - wallet1, 20n * U, "and arrived in B's wallet");
// the emergency exit: A's 30 (the change of its last deposit) straight back to A's wallet
const label = [...A.depositors.keys()].at(-1)!;
const exit = A.exits().find((e) => e.label === label && e.asset === USDC);
assert.ok(exit, "A can exit its own deposit");
assert.equal(exit.amount, 30n * U);
assert.equal(exit.now, 30n * U);
assert.equal(exit.depositor, A.wallet, "a ragequit pays the depositing wallet");
const walletA = await usdc(A.wallet);
await A.ragequit(exit);
await keeper();
A = await A.sync();
assert.equal(A.balance(USDC).spendable, a0, "A's 30 left the pool");
assert.equal((await usdc(A.wallet)) - walletA, 30n * U, "and arrived in A's wallet, with no association proof");
assert.ok(!A.exits().some((e) => e.label === label), "nothing left to exit from that deposit");
console.log(`account.check (v2): ok (A deposited 50, sent 20 privately to ${shieldedAddress(B.keys).slice(0, 12)}…; B found it from the chain alone and withdrew it; A took its 30 back with the emergency exit)`);
void api.destroy();
process.exit(0);

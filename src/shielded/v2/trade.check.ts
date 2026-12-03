// bun src/shielded/v2/trade.check.ts [rpc]: M12 stages 2 and 3 on a live V2 deployment (the local chain, after
// LocalSetupV2). Two V2 accounts trade in a spot call that the keeper runs with nobody driving it: A sells 0.05 test UETH,
// B buys it (and places a second order it cancels). Orders travel sealed to the operator key; the keeper pins the call at
// its time, opens every order, clears, proves the shards (bb), settles in one transaction and seals each fill and refund
// back to its owner. Both accounts find their fills from the chain alone; B withdraws its UETH. Real proofs throughout.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { Contract, HDNodeWallet, Interface, JsonRpcProvider, Mnemonic, NonceManager } from "ethers";
import { proveShards } from "../../../circuits_v2/prove-shards";
import { KEY_MESSAGE, keysFromSignature } from "../crypto";
import { ready } from "../protocol";
import { V2LiveAccount } from "./account";
import { appendQueued, pinDue, scheduleCall, settlePinned } from "./keeper";
import { pqFingerprint, pqKeys } from "./pq";

await ready();
const RPC = process.argv[2] ?? "http://127.0.0.1:8545";
const provider = new JsonRpcProvider(RPC, undefined, { pollingInterval: 100 });
const chainId = Number((await provider.getNetwork()).chainId);
if (chainId !== 31337) throw new Error("uses anvil's public dev accounts: local chains only");
const D = JSON.parse(readFileSync(`contracts/deployments/${chainId}-v2.json`, "utf8")) as Record<string, string>;
const ANVIL = Mnemonic.fromPhrase("test test test test test test test test test test test junk");
const wallets = [0, 1, 2].map((i) => HDNodeWallet.fromMnemonic(ANVIL, `m/44'/60'/0'/0/${i}`).connect(provider));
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
const POOL = D.PoolV2H!;
const operator = keysFromSignature(await wallets[2]!.signMessage(KEY_MESSAGE)); // the operator key (dev account 2)
const keeper = { rpcUrl: RPC, pool: POOL, send: sender(0), prove }; // dev account 0: the scheduler
const directory = new Map<string, string>(); // stands in for /api/v2/pqkey
const open = async (i: number) => {
  const a = new V2LiveAccount(keysFromSignature(await wallets[i]!.signMessage(KEY_MESSAGE)), await wallets[i]!.getAddress(), { rpcUrl: RPC, chainId, pool: POOL, send: sender(i), prove, operatorViewPub: operator.viewPub, operatorPqPub: pqKeys(operator.viewPriv).publicKey, pqKey: async (h) => directory.get(h) ?? null });
  directory.set(pqFingerprint(a.pq.publicKey), a.pq.publicKey);
  return a.sync();
};

const m = await new Contract(D.MarketRegistry!, ["function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))"], provider).getFunction("market")(1);
if (!m.listed) throw new Error("market 1 is not listed: run contracts/script/LocalSetupV2.s.sol first");
const [USDC, UETH, UNIT, U] = [BigInt(D.usdc!), BigInt(m.asset), BigInt(m.unit), 1_000_000n];
const ERC20 = new Interface(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const balanceOf = async (token: string, who: string) => BigInt(await provider.call({ to: token, data: ERC20.encodeFunctionData("balanceOf", [who]) }));

let [A, B] = [await open(0), await open(1)];
const before = { aU: A.balance(USDC).spendable, aE: A.balance(UETH).spendable, bU: B.balance(USDC).spendable, bE: B.balance(UETH).spendable };

// A shields 0.1 UETH; B gets 30 USDC in its wallet and shields it
await A.deposit(UETH, 100_000n * UNIT);
await sender(0)(D.usdc!, ERC20.encodeFunctionData("transfer", [B.wallet, 30n * U]));
await B.deposit(USDC, 30n * U);
await appendQueued(keeper);
[A, B] = [await A.sync(), await B.sync()];

// a call in ten minutes; A sells 0.05 UETH at $240 or better, B buys 0.05 at $260 or better, and places a second buy
const callTime = (await provider.getBlock("latest"))!.timestamp + 600;
const id = await scheduleCall(keeper, 1, callTime);
const qty = 50_000n;
await A.placeSpot(id, { buy: false, qty, limitUsd: 240_000_000n, lock: qty });
await B.placeSpot(id, { buy: true, qty, limitUsd: 260_000_000n, lock: 13_130_001n }); // 0.05 × $260 + 1%
await appendQueued(keeper); // B's change, so it can place a second order
B = await B.sync();
await B.placeSpot(id, { buy: true, qty: 10_000n, limitUsd: 255_000_000n, lock: 2_600_000n });
B = await B.sync();
const second = B.orders.find((o) => o.id === id && o.qty === 10_000n);
assert.ok(second && second.status === "resting", "B finds its second order from the chain");
await B.cancel(second);
await appendQueued(keeper);
[A, B] = [await A.sync(), await B.sync()];
assert.equal(B.orders.find((o) => o.commitment === second.commitment)?.status, "cancelled");

// the call time comes (the clock jumps; the mock feed gets a fresh price, a price keeper's job); the keeper pins and settles
await provider.send("evm_setNextBlockTimestamp", [callTime]);
await provider.send("evm_mine", []);
await sender(0)(m.feed, new Interface(["function push(int256)"]).encodeFunctionData("push", [250n * 10n ** 8n]));
assert.deepEqual(await pinDue(keeper), [id], "the keeper pins the call at its time");
const t0 = Date.now();
assert.deepEqual(await settlePinned(keeper, operator, proveShards), [id], "and settles it");
const secs = Math.round((Date.now() - t0) / 1000);
await appendQueued(keeper);
[A, B] = [await A.sync(), await B.sync()];

// both find their results from the chain alone
const settled = new Interface(["event CallSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, uint256 excluded, bytes notes)"]);
const log = (await provider.getLogs({ address: POOL, topics: [settled.getEvent("CallSettled")!.topicHash, "0x" + BigInt(id).toString(16).padStart(64, "0")], fromBlock: 0 }))[0]!;
const pStar = BigInt(settled.parseLog(log)!.args.pStar);
const paid = (qty * pStar) / U;
const fee = (paid * 5n) / 10_000n; // 5 bps on each side
assert.equal(B.balance(UETH).spendable - before.bE, qty * UNIT, "B: +0.05 UETH");
assert.equal(before.bU + 30n * U - B.balance(USDC).spendable, paid + fee, "B paid p* × qty and the fee; the rest of its lock came back");
const got = A.balance(USDC).spendable - before.aU;
assert.equal(got, paid - fee, "A: the proceeds, less the fee");
assert.equal(A.balance(UETH).spendable - before.aE, 50_000n * UNIT, "A kept the 0.05 UETH it did not sell");
assert.ok(A.orders.some((o) => o.id === id && o.status === "settled"));

// B withdraws its UETH to its wallet
const w0 = await balanceOf(m.asset, B.wallet);
await B.withdraw(UETH, qty * UNIT, B.wallet);
assert.equal((await balanceOf(m.asset, B.wallet)) - w0, qty * UNIT, "the filled UETH arrived in B's wallet");
// post-quantum sealing was used: both order copies hybrid (0x51), every settlement result under its order's key (0x53)
const pqLogs = new Interface([
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder)",
  "event CallSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, uint256 excluded, bytes notes)",
]);
const idTopic = "0x" + BigInt(id).toString(16).padStart(64, "0");
const AbiC = (await import("ethers")).AbiCoder.defaultAbiCoder();
for (const l of await provider.getLogs({ address: POOL, topics: [pqLogs.getEvent("OrderResting")!.topicHash, idTopic], fromBlock: 0 })) {
  const [copies] = AbiC.decode(["bytes[]"], pqLogs.parseLog(l)!.args.sealedOrder) as unknown as [string[]];
  assert.ok(copies.length === 2 && copies.every((c) => c.startsWith("0x51")), "order copies sealed post-quantum");
}
const [notes] = AbiC.decode(["bytes[]"], settled.parseLog(log)!.args.notes) as unknown as [string[]];
assert.ok(notes.length > 0 && notes.every((n) => n.startsWith("0x53")), "settlement results sealed under each order's key");

// A pays B's post-quantum address 1 USDC: both outputs of the payment sealed post-quantum, and B finds it from the chain.
// A directory that withholds or swaps B's key stops the payment instead of downgrading it.
const bHash = pqFingerprint(B.pq.publicKey);
const bKey = directory.get(bHash)!;
const bU = B.balance(USDC).spendable;
directory.delete(bHash);
await assert.rejects(A.transfer(USDC, U, B.address), /post-quantum key/, "a withheld key stops the payment");
directory.set(bHash, A.pq.publicKey);
await assert.rejects(A.transfer(USDC, U, B.address), /post-quantum key/, "a swapped key is refused");
directory.set(bHash, bKey);
const payTx = await A.transfer(USDC, U, B.address);
await appendQueued(keeper);
[A, B] = [await A.sync(), await B.sync()];
assert.equal(B.balance(USDC).spendable - bU, U, "B received 1 USDC at its post-quantum address");
const transacted = new Interface(["event Transacted(bytes32 indexed nullifier0, bytes32 indexed nullifier1, uint8 kind, address indexed asset, address to, uint256 released, address relayer, uint256 fee, bytes memo)"]);
const payLog = (await provider.getTransactionReceipt(payTx))!.logs.map((l) => { try { return transacted.parseLog(l); } catch { return null; } }).find(Boolean)!;
const [payMemo] = AbiC.decode(["bytes[]"], payLog.args.memo) as unknown as [string[]];
assert.ok(payMemo.length === 2 && payMemo.every((m) => m.startsWith("0x51")), "the payment and its change sealed post-quantum");

console.log(`trade.check (v2): ok, post-quantum sealing and addresses (B paid at its post-quantum address; withheld and swapped keys refused)`);
console.log(`trade.check (v2): ok, post-quantum sealing (call ${id} at p* $${Number(pStar) / 1e6}: the keeper pinned it, opened the sealed orders, settled in one transaction (shards proven in ${secs} s); A got ${Number(got) / 1e6} USDC, B 0.05 UETH and its lock's rest, a cancelled order came back; B withdrew the UETH)`);
void api.destroy();
process.exit(0);

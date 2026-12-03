// bun src/server/luminary/v2/relay.check.ts [rpc]: the V2 relayer on the local chain (after LocalSetupV2), real proofs and
// the real database (relay rows are removed at the end). An account deposits from its wallet, then makes a private
// transfer, a withdrawal and a sealed order that the relayer sends: the account's wallet sends nothing after the deposit.
// The same call again is answered with its first transaction; a tampered call is refused before sending (and can be
// retried); a call carrying a relayer fee, or a deposit, is refused outright.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import {
  HDNodeWallet,
  Interface,
  JsonRpcProvider,
  Mnemonic,
  NonceManager,
  Wallet,
  ZeroAddress,
  getAddress,
} from "ethers";
import { rpc } from "../db";
import { KEY_MESSAGE, keysFromSignature } from "@/shielded/crypto";
import { ready } from "@/shielded/protocol";
import { V2LiveAccount } from "@/shielded/v2/account";
import { appendQueued, scheduleCall } from "@/shielded/v2/keeper";
import { pqFingerprint, pqKeys } from "@/shielded/v2/pq";
import { RELAYABLE, type RelayDeps, relayKind, relayV2 } from "./relay";

await ready();
const RPC = process.argv[2] ?? "http://127.0.0.1:8545";
const provider = new JsonRpcProvider(RPC, undefined, { pollingInterval: 200, staticNetwork: true });
if (Number((await provider.getNetwork()).chainId) !== 31337)
  throw new Error("local chain only (anvil's public dev accounts)");
const D = JSON.parse(readFileSync("contracts/deployments/31337-v2.json", "utf8")) as Record<
  string,
  string
>;
const POOL = D.PoolV2H!;
const USDC = getAddress(D.usdc!);
const ANVIL = Mnemonic.fromPhrase("test test test test test test test test test test test junk");
const hd = (i: number) => HDNodeWallet.fromMnemonic(ANVIL, `m/44'/60'/0'/0/${i}`).connect(provider);
const scheduler = new NonceManager(hd(0));
const user = hd(5); // the account's wallet: deposits only
const userSender = new NonceManager(user);
const relayer = new Wallet(hd(6).privateKey, provider);
const d: RelayDeps = { rpc: provider, pool: POOL, relayer, daily: 300 };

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
  (w: HDNodeWallet | NonceManager) =>
  async (to: string, data: string, value = 0n) => {
    const r = await (await w.sendTransaction({ to, data, value })).wait();
    if (r?.status !== 1) throw new Error("reverted");
    return r.hash;
  };
const keeper = { rpcUrl: RPC, pool: POOL, send: fromWallet(scheduler), prove };
// the user's wallet gets test USDC and gas from dev account 0
await fromWallet(scheduler)(
  USDC,
  new Interface(["function transfer(address,uint256) returns (bool)"]).encodeFunctionData(
    "transfer",
    [user.address, 50_000_000n],
  ),
);
await fromWallet(scheduler)(user.address, "0x", 10n ** 18n);

// the app's send: pool calls through the relayer, the rest (deposit, approve) from the wallet
const relayed: string[] = [];
const viaRelay = async (to: string, data: string, value = 0n) => {
  const sel = data.slice(0, 10);
  if (
    value === 0n &&
    to.toLowerCase() === POOL.toLowerCase() &&
    RELAYABLE.fragments.some((f) => (f as unknown as { selector: string }).selector === sel)
  ) {
    const { tx } = await relayV2(d, data);
    relayed.push(data);
    return tx;
  }
  return fromWallet(userSender)(to, data, value);
};
const keys = keysFromSignature(await user.signMessage(KEY_MESSAGE));
const other = keysFromSignature(await hd(7).signMessage(KEY_MESSAGE));
const otherPq = pqKeys(other.viewPriv).publicKey;
const opPub = keysFromSignature(await hd(2).signMessage(KEY_MESSAGE)).viewPub;
const open = () =>
  new V2LiveAccount(keys, user.address, {
    rpcUrl: RPC,
    chainId: 31337,
    pool: POOL,
    send: viaRelay,
    prove,
    operatorViewPub: opPub,
    pqKey: async (h) => (h === pqFingerprint(otherPq) ? otherPq : null),
  }).sync();
const { pqAddress } = await import("@/shielded/v2/pq");

let A = await open();
await A.deposit(BigInt(USDC), 30_000_000n); // from the wallet (approve + deposit)
await appendQueued(keeper);
A = await open();
const walletNonce = await provider.getTransactionCount(user.address);
const relayerNonce = await provider.getTransactionCount(relayer.address);

// a private transfer, then a withdrawal to a fresh address, both sent by the relayer
await A.transfer(BigInt(USDC), 5_000_000n, pqAddress(other, otherPq));
await appendQueued(keeper);
A = await open();
const fresh = Wallet.createRandom().address;
await A.withdraw(BigInt(USDC), 4_000_000n, fresh);
const bal = BigInt(
  await provider.call({
    to: USDC,
    data: new Interface(["function balanceOf(address) view returns (uint256)"]).encodeFunctionData(
      "balanceOf",
      [fresh],
    ),
  }),
);
assert.equal(bal, 4_000_000n, "the withdrawal arrived at a fresh address");
await appendQueued(keeper);
A = await open();

// a sealed order, sent by the relayer
const callId = await scheduleCall(keeper, 1, (await provider.getBlock("latest"))!.timestamp + 600);
await A.placeSpot(callId, { buy: true, qty: 10_000n, limitUsd: 260_000_000n, lock: 2_700_000n });
assert.ok(
  (await A.sync()).orders.some((o) => o.id === callId && o.status === "resting"),
  "the order rests in the call",
);

assert.equal(
  await provider.getTransactionCount(user.address),
  walletNonce,
  "the wallet sent nothing after its deposit",
);
assert.equal(
  await provider.getTransactionCount(relayer.address),
  relayerNonce + 3,
  "the relayer sent the transfer, the withdrawal and the order",
);
assert.deepEqual(relayed.map(relayKind), ["transact", "transact", "placeOrder"]);

// the same call again: its first transaction, nothing sent
const first = await relayV2(d, relayed[0]!);
assert.equal(
  await provider.getTransactionCount(relayer.address),
  relayerNonce + 3,
  "a repeat is not sent again",
);
assert.match(first.tx, /^0x[0-9a-f]{64}$/);
// a tampered call: refused before sending, and the claim is freed
const tampered =
  relayed[1]!.slice(0, -10) +
  (relayed[1]!.slice(-10, -8) === "00" ? "01" : "00") +
  relayed[1]!.slice(-8);
await assert.rejects(relayV2(d, tampered), /refused this transaction/);
await assert.rejects(
  relayV2(d, tampered),
  /refused this transaction/,
  "and can be tried again (still refused, nothing sent)",
);
assert.equal(
  await provider.getTransactionCount(relayer.address),
  relayerNonce + 3,
  "nothing sent for a tampered call",
);
// a relayer fee, or a deposit: refused outright
const parsed = RELAYABLE.parseTransaction({ data: relayed[0]! })!;
const t = [...parsed.args[0]] as unknown[];
t[7] = 1n; // fee
t[9] = relayer.address; // relayer
assert.throws(
  () => relayKind(RELAYABLE.encodeFunctionData("transact", [t, parsed.args[1], parsed.args[2]])),
  /no relayer fee/,
);
const deposit = new Interface([
  "function deposit(uint8,address,uint256,bytes32,bytes)",
]).encodeFunctionData("deposit", [0, USDC, 1n, "0x" + "00".repeat(32), "0x"]);
assert.throws(
  () => relayKind(deposit),
  /sends V2 transfers, withdrawals, orders and reclaims only/,
);
void ZeroAddress;

await rpc("lum_v2_relay_release", { p_hash: "none" });
console.log(
  "relay.check: ok (transfer, withdrawal to a fresh address and order sent by the relayer; the wallet sent nothing after its deposit; a repeat not resent; tampered, fee-carrying and deposit calls refused, nothing sent)",
);
void api.destroy();
process.exit(0);

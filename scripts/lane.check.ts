// bun scripts/lane.check.ts [rpc]: V2 private perps, stage P4, on the local chain (contracts/script/DeployV2.s.sol puts
// both pools and both lane desks on it; Elysium's pool and HyperEVM's pool in production), real proofs throughout.
// A V2 account deposits 30 USDC of margin (the perps balance) into pool E from its wallet; then, with its wallet sending
// nothing more: splits off 20, sends the 20 over the lane to pool H (a lane-out bound to the lane's context, paying the
// account's first exit address), the lane attester signs it and attests it on H, and the account completes it there:
// a 20 USDC margin note on H that its sync finds. Then 5 of it goes back the same way, H to E. Balances at the end:
// 15 on E (10 of change plus the 5 back), 15 on H. A lane is attested once, and a second exit address is used for the
// second lane.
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
  getAddress,
} from "ethers";
import { KEY_MESSAGE, keysFromSignature } from "../src/shielded/crypto";
import { ready } from "../src/shielded/protocol";
import { V2LiveAccount } from "../src/shielded/v2/account";
import { appendQueued } from "../src/shielded/v2/keeper";
import { attestPass, pairKey } from "../src/shielded/v2/laneKeeper";
import { NOTE_KIND } from "../src/shielded/v2/notes";

await ready();
const RPC = process.argv[2] ?? "http://127.0.0.1:8545";
const provider = new JsonRpcProvider(RPC, undefined, { pollingInterval: 200, staticNetwork: true });
if (Number((await provider.getNetwork()).chainId) !== 31337)
  throw new Error("local chain only (anvil's public dev accounts)");
const D = JSON.parse(readFileSync("contracts/deployments/31337-v2.json", "utf8")) as Record<
  string,
  string
>;
const [POOL_E, POOL_H, LANE_E, LANE_H, USDC] = [
  D.PoolV2E!,
  D.PoolV2H!,
  D.LaneDeskE!,
  D.LaneDeskH!,
  getAddress(D.usdc!),
];
const MARGIN = NOTE_KIND.Margin;
const ANVIL = Mnemonic.fromPhrase("test test test test test test test test test test test junk");
const hd = (i: number) => HDNodeWallet.fromMnemonic(ANVIL, `m/44'/60'/0'/0/${i}`).connect(provider);
const deployer = new NonceManager(hd(0)); // owner and attester of both lane desks (DeployV2)
const relayer = new NonceManager(hd(6)); // stands in for the V2 relayer: sends everything after the deposit
const user = Wallet.createRandom().connect(provider); // fresh each run: no notes or lanes from an earlier run
const userSender = new NonceManager(user);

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
const ERC20 = new Interface([
  "function transfer(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);
const keeperE = { rpcUrl: RPC, pool: POOL_E, send: fromWallet(deployer), prove };
const keeperH = { rpcUrl: RPC, pool: POOL_H, send: fromWallet(deployer), prove };
const start = await provider.getBlockNumber();

// both lane desks hold inventory (the treasury pre-positions it); the user's wallet gets test USDC and gas
for (const desk of [LANE_E, LANE_H])
  await fromWallet(deployer)(USDC, ERC20.encodeFunctionData("transfer", [desk, 100_000_000n]));
await fromWallet(deployer)(USDC, ERC20.encodeFunctionData("transfer", [user.address, 30_000_000n]));
await fromWallet(deployer)(user.address, "0x", 10n ** 18n);

const keys = keysFromSignature(await user.signMessage(KEY_MESSAGE));
let walletSends = true; // the wallet deposits; after that the relayer sends
const send = async (to: string, data: string, value = 0n) =>
  (walletSends ? fromWallet(userSender) : fromWallet(relayer))(to, data, value);
const open = (pool: string) =>
  new V2LiveAccount(keys, user.address, {
    rpcUrl: RPC,
    chainId: 31337,
    pool,
    send,
    prove,
    operatorViewPub: keys.viewPub,
  }).sync();
const side = (desk: string) => ({ rpc: provider, chainId: 31337n, desk });
const PAIRS = { [pairKey(31337n, USDC)]: pairKey(31337n, USDC) }; // one chain locally: USDC to USDC
const DESKS = [LANE_E, LANE_H].map((desk) => ({ desk, rpcUrl: RPC, fromBlock: start }));
const mine = async () => {
  for (let i = 0; i < 4; i++) await provider.send("evm_mine", []); // the attester waits 3 confirmations
};

// 1. pool E: 30 USDC of margin from the wallet
let E = await open(POOL_E);
await E.deposit(BigInt(USDC), 30_000_000n, MARGIN);
await appendQueued(keeperE);
E = await open(POOL_E);
assert.equal(E.balance(BigInt(USDC), MARGIN).spendable, 30_000_000n);
walletSends = false;
const walletNonce = await provider.getTransactionCount(user.address);

// 2. split off 20, then send it over the lane to pool H, paying exit address 0
await E.split(BigInt(USDC), 20_000_000n, MARGIN);
await appendQueued(keeperE);
E = await open(POOL_E);
const j0 = await E.nextExit(DESKS);
assert.equal(j0, 0);
const out1 = await E.laneOut(
  LANE_E,
  { chainId: 31337, desk: LANE_H, asset: USDC },
  BigInt(USDC),
  20_000_000n,
  MARGIN,
  j0,
);

// 3. the attester attests it on H, once
await mine();
const pass = await attestPass(
  side(LANE_E),
  side(LANE_H),
  hd(0),
  fromWallet(deployer),
  start,
  PAIRS,
);
assert.equal(pass.done.length, 1);
assert.equal(pass.done[0]!.lane.amount, 20_000_000n);
assert.equal(pass.done[0]!.lane.exit, out1.exit);
assert.equal(
  (await attestPass(side(LANE_E), side(LANE_H), hd(0), fromWallet(deployer), start, PAIRS)).done
    .length,
  0,
  "attested once",
);
// a pair the attester does not allow is never signed
assert.equal(
  (await attestPass(side(LANE_E), side(LANE_H), hd(0), fromWallet(deployer), start, {})).done
    .length,
  0,
);

// 4. the account completes it on H: a 20 USDC margin note there
let H = await open(POOL_H);
await H.completeLane(LANE_H, pass.done[0]!.lane, j0);
await appendQueued(keeperH);
H = await open(POOL_H);
assert.equal(
  H.balance(BigInt(USDC), MARGIN).spendable,
  20_000_000n,
  "the lane arrived as margin on H",
);
E = await open(POOL_E);
assert.equal(E.balance(BigInt(USDC), MARGIN).spendable, 10_000_000n, "10 of change stayed on E");

// 5. 5 back, H to E, through exit address 1 of the H desk's lanes (each desk's exits are counted on that desk)
await H.split(BigInt(USDC), 5_000_000n, MARGIN);
await appendQueued(keeperH);
H = await open(POOL_H);
const j1 = await H.nextExit(DESKS);
assert.equal(j1, 1, "a new exit address for the second lane, never exit 0 again");
await H.laneOut(
  LANE_H,
  { chainId: 31337, desk: LANE_E, asset: USDC },
  BigInt(USDC),
  5_000_000n,
  MARGIN,
  j1,
);
await mine();
const back = await attestPass(
  side(LANE_H),
  side(LANE_E),
  hd(0),
  fromWallet(deployer),
  start,
  PAIRS,
);
assert.equal(back.done.length, 1);
E = await open(POOL_E);
await E.completeLane(LANE_E, back.done[0]!.lane, j1);
await appendQueued(keeperE);
E = await open(POOL_E);
H = await open(POOL_H);
assert.equal(E.balance(BigInt(USDC), MARGIN).spendable, 15_000_000n, "E: 10 of change and 5 back");
assert.equal(H.balance(BigInt(USDC), MARGIN).spendable, 15_000_000n, "H: 20 in, 5 out");
assert.equal(
  await provider.getTransactionCount(user.address),
  walletNonce,
  "the wallet sent nothing after its deposit",
);
console.log(
  "lane.check: ok (margin E -> H -> E over the lane with real proofs; the wallet only deposited)",
);
process.exit(0);

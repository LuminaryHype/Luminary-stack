// bun scripts/outcome.check.ts [rpc]: V2 Private Outcomes through the outcome keeper (src/shielded/v2/outcomeKeeper.ts) on
// the local chain, real proofs throughout (outcome_order with bb.js, outcome_cross shards with bb natively). HyperCore is
// the Foundry suite's simulation (scripts/perps-local.ts installs it): the HIP-4 outcome's YES book at 0.55 / 0.60, the
// desk's spot balances, and Circle's USDC deposit wallet. One user alone, through the app's own account (V2LiveAccount:
// placeOutcome, syncOutcomes, takeBackOutcome, claimOutcome, as /v2/outcomes runs them), buys 20 YES up to $0.70, places
// and takes back a sell, and claims after the resolution. The keeper:
//   - does not quote a call nobody else is in;
//   - quotes the user's call (the desk's own shielded account: YES at the bid, NO at 1 − the ask);
//   - pins it, finds the float short of the split, tops it up from the buffer (toCore), then settles: the lone buy fills
//     at the ask against the desk's NO buy, 20 complete sets split on HyperCore from the quote bridged in;
//   - books the desk's NO shares and margin left; the account finds its fill from its sealed result;
//   - proposes the resolution once HyperCore settled YES, moves the payout to the buffer (toEvm) after the veto window,
//     and finalizes: the pool gets exactly what the YES notes are owed.
// Needs anvil with contracts/script/DeployV2.s.sol deployed and `forge build` (the simulation's artifacts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Contract, Interface, ZeroAddress, hexlify, randomBytes } from "ethers";
import { KEY_MESSAGE, keysFromSignature } from "../src/shielded/crypto";
import { hex } from "../src/shielded/protocol";
import { appendQueued } from "../src/shielded/v2/keeper";
import { NOTE_KIND, noteV2 } from "../src/shielded/v2/notes";
import {
  type DeskQuoter,
  type OutcomeKeeperDeps,
  OUTCOMES,
  pinDue,
  quoteDue,
  resolveDue,
  scheduleOutcomeCall,
  settlePinned,
} from "../src/shielded/v2/outcomeKeeper";
import { type OwnedNote, V2Account } from "../src/shielded/v2/sdk";
import { V2LiveAccount } from "../src/shielded/v2/account";
import { proveOutcomeShards } from "../circuits_v2/prove-shards";
import { perpsLocal } from "./perps-local";

const L = await perpsLocal(process.argv[2]);
const { abi, POOL, USDC, send, operator, operatorPq } = L;
const D = JSON.parse(readFileSync("contracts/deployments/31337-v2.json", "utf8")) as Record<string, string>;
const DESK = D.OutcomeDesk!;
const MKT = 1_000 + ((await L.now()) % 50_000); // a fresh market each run: a market resolves once
const OUTCOME = 5915;
const SHARE_WEI = 100_000n;
const [YES_TOKEN, NO_TOKEN] = [100_000_000n + 10n * BigInt(OUTCOME), 100_000_001n + 10n * BigInt(OUTCOME)];
const at = (a: string) => "0x" + a.slice(2).padStart(40, "0");
const [SPOT_BALANCE, TOKEN_INFO, CORE_WRITER] = ["0x801", "0x80c", "0x3333333333333333333333333333333333333333"].map(at) as [string, string, string];
const SIM = new Interface(["function set(bytes,bytes)", "function count() view returns (uint256)", "function actions(uint256) view returns (address sender, bytes data)"]);
const setRead = (to: string, input: string, output: string) => send(to, SIM.encodeFunctionData("set", [input, output]));
const core = (token: bigint, wei: bigint) => setRead(SPOT_BALANCE, abi.encode(["address", "uint64"], [DESK, token]), abi.encode(["uint64", "uint64", "uint64"], [wei, 0, 0]));
const randomField = () => BigInt(hexlify(randomBytes(31)));
const desk = new Contract(DESK, OUTCOMES, L.provider);
const OWNER = new Interface([
  "function setOutcome(uint32,uint32,uint64,uint16)",
  "function setCoreTokens(uint32,uint64,uint64)",
  "function setMarket(uint32,tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))",
]);

// --- HyperCore: Circle's USDC deposit wallet behind token 0, the outcome market, the desk's balances
const wallet = await (async () => {
  const art = JSON.parse(readFileSync("contracts/out/CoreDesk.t.sol/MockDepositWallet.json", "utf8")) as { bytecode: { object: string } };
  const hash = await send(undefined as unknown as string, art.bytecode.object + abi.encode(["address"], [USDC]).slice(2));
  return (await L.provider.getTransactionReceipt(hash))!.contractAddress!;
})();
await setRead(TOKEN_INFO, abi.encode(["uint64"], [0]), abi.encode(["tuple(string,uint64[],uint64,address,address,uint8,uint8,int8)"], [["USDC", [], 0, ZeroAddress, wallet, 8, 8, -2]]));
await send(D.MarketRegistry!, OWNER.encodeFunctionData("setMarket", [MKT, [4, 1, at("0x0dd5"), USDC, ZeroAddress, 0, 1, 100, 60, 300, 0, 0, 0, 0, 2, true]]));
if (!(await desk.getFunction("outcomes")(MKT)).set) await send(DESK, OWNER.encodeFunctionData("setOutcome", [MKT, OUTCOME, SHARE_WEI, 14]));
await send(DESK, OWNER.encodeFunctionData("setCoreTokens", [MKT, YES_TOKEN, NO_TOKEN]));
for (const t of [0n, YES_TOKEN, NO_TOKEN]) await core(t, 0n); // no float yet
const deposited = new Interface(["function lastAmount() view returns (uint256)", "function lastFrom() view returns (address)"]);
const lastDeposit = async () => {
  const w = new Contract(wallet, deposited, L.provider);
  return { from: (await w.getFunction("lastFrom")()) as string, amount: BigInt(await w.getFunction("lastAmount")()) };
};
const lastAction = async () => {
  const w = new Contract(CORE_WRITER, SIM, L.provider);
  return (await w.getFunction("actions")(BigInt(await w.getFunction("count")()) - 1n)) as { sender: string; data: string };
};

// --- accounts: margin deposits into PoolV2H (each deposit its own note)
async function account(amounts: bigint[]) {
  const { w, send: own } = await L.wallet(amounts.reduce((a, b) => a + b, 0n));
  const keys = keysFromSignature(await w.signMessage(KEY_MESSAGE));
  const notes: OwnedNote[] = [];
  for (const amount of amounts) {
    const label = BigInt(await new Contract(POOL, ["function depositLabel(address) view returns (uint256)"], L.provider).getFunction("depositLabel")(w.address));
    const blinding = randomField();
    const commitment = noteV2(NOTE_KIND.Margin, BigInt(USDC), amount, 0n, keys.owner, blinding, label);
    const proof = await L.prove("deposit_v2", { owner: keys.owner, blinding, commitment, kind: NOTE_KIND.Margin, asset: BigInt(USDC), amount, label });
    await own(USDC, new Interface(["function approve(address,uint256) returns (bool)"]).encodeFunctionData("approve", [POOL, amount]));
    await own(POOL, new Interface(["function deposit(uint8,address,uint256,bytes32,bytes) payable"]).encodeFunctionData("deposit", [NOTE_KIND.Margin, USDC, amount, hex(commitment), proof]));
    notes.push({ kind: "Margin", asset: BigInt(USDC), amount, aux: 0n, blinding, label, leaf: -1 });
  }
  return { keys, notes };
}
const deskAcct = await account([40_000_000n, 40_000_000n]);
// the user: the app's own account (V2LiveAccount), as /v2/outcomes runs it
const uw0 = await L.wallet(50_000_000n);
const user = new V2LiveAccount(keysFromSignature(await uw0.w.signMessage(KEY_MESSAGE)), uw0.w.address, {
  rpcUrl: "http://127.0.0.1:8545", chainId: 31337, pool: POOL, fromBlock: 0, send: uw0.send, prove: L.prove,
  operatorViewPub: operator.viewPub, operatorPqPub: operatorPq,
});
await user.deposit(BigInt(USDC), 50_000_000n, BigInt(NOTE_KIND.Margin));
const tree = L.tree;
await appendQueued(tree);
const sync = async () => (await user.sync()).syncOutcomes(DESK, 0);
const margin = () => user.notes.filter((n) => n.kind === BigInt(NOTE_KIND.Margin) && !n.spent).reduce((a, n) => a + n.amount, 0n);
await sync();
assert.equal(margin(), 50_000_000n);

// --- the keeper
let bookNow: { bid: bigint; ask: bigint } | null = { bid: 550_000n, ask: 600_000n };
let settledAt: bigint | null = null;
const quoter: DeskQuoter = { keys: deskAcct.keys, notes: deskAcct.notes, orders: [], qty: 15n }; // under the $10 minimum buy on both sides at this book: each side tops up (YES 19 shares, NO 25)
const k: OutcomeKeeperDeps = {
  rpcUrl: "http://127.0.0.1:8545",
  desk: DESK,
  fromBlock: 0,
  send,
  prove: L.prove,
  proveShards: proveOutcomeShards,
  operator,
  book: async (o) => (assert.equal(o, OUTCOME), bookNow),
  settled: async () => settledAt,
  quoter,
  log: (m) => console.log("  keeper:", m),
};

// a call nobody is in: no quote
const idle = await scheduleOutcomeCall(k, MKT, (await L.now()) + 600);
k.since = idle;
await L.warp(560);
assert.deepEqual(await quoteDue(k), [], "no quote into an empty call");
await L.warp(60);
assert.deepEqual(await pinDue(k), [idle]);
assert.ok((await desk.getFunction("calls")(idle)).voided, "an empty call voids");

// the user's call: one YES buy, 20 shares up to $0.70
const callTime = (await L.now()) + 600;
const id = await scheduleOutcomeCall(k, MKT, callTime);
k.since = id;
const lock = (20n * 700_000n * 10_010n + 9_999n) / 10_000n; // 20 shares at $0.70 and the 0.1% fee: $14.014
const placed = await user.placeOutcome(DESK, id, { side: 0, buy: true, qty: 20n, limitUsd: 700_000n, lock });
await sync();
assert.deepEqual(user.outcomeOrders.map((o) => [o.commitment, o.status]), [[placed, "resting"]], "the account finds its order");
assert.deepEqual(await quoteDue(k), [], "no quote before the lead");
await L.warp(callTime - 60 - (await L.now()));
const quoted = await quoteDue(k);
assert.deepEqual(quoted, [{ id, bid: 550_000n, ask: 600_000n, sides: [0, 1] }], "the desk quotes both sides");
assert.deepEqual(quoter.orders.filter((o) => o.id === id).map((o) => o.order.qty), [19n, 25n], "each side sized up to the $10 minimum buy");
assert.equal(Number((await desk.getFunction("calls")(id)).live), 3);
assert.deepEqual(await quoteDue(k), [], "once a call");

await L.warp(callTime - (await L.now()));
assert.deepEqual(await pinDue(k), [id]);

// the float is empty: the keeper tops it up from the buffer and settles next pass
await L.pay(DESK, 20_000_000n);
assert.deepEqual(await settlePinned(k), [], "not settled while the float is short");
assert.deepEqual(await lastDeposit(), { from: DESK, amount: 20_000_000n }, "toCore bridged the gap");
await core(0n, 20n * 100_000_000n); // HyperCore credits it a block later
const poolBefore = await L.balance(POOL);
const [r] = await settlePinned(k);
assert.ok(r && (await desk.getFunction("calls")(id)).settled, "settled");
assert.equal(r.pStar, 600_000n, "the lone buy fills at the ask");
assert.equal(r.sets, 20n, "20 complete sets");
assert.deepEqual(r.totals, [20n, 0n, 20n, 0n, 20_000_000n, 0n], "20 YES and 20 NO bought for $12 + $8");
assert.deepEqual(await lastDeposit(), { from: DESK, amount: 20_000_000n }, "the buyers' quote was bridged to HyperCore");
assert.equal(poolBefore - (await L.balance(POOL)), 20_000_000n, "and left the pool");
const act = await lastAction();
assert.equal(act.sender, DESK);
assert.equal(act.data, "0x01000011" + abi.encode(["uint8", "uint32", "uint32", "uint64"], [0, 0, OUTCOME, 20n * SHARE_WEI]).slice(2), "action 17: split 20 sets");
await appendQueued(tree);

// the account rebuilds its fill from its sealed result; the desk's notes are booked by the keeper
const inTree = new Set(await L.leaves());
await sync();
const [o1] = user.outcomeOrders;
assert.deepEqual([o1?.status, o1?.filled, o1?.price], ["settled", 20n, 600_000n], "filled 20 at $0.60");
const held = () => user.holdings.filter((h) => h.market === MKT).map((h) => [h.side, h.shares]);
assert.deepEqual(held(), [[0, 20n]], "the account holds 20 YES");
assert.equal(margin(), 50_000_000n - 12_012_000n, "$12 for the shares and $0.012 fee; the rest of the lock came back");
const deskV = new V2Account(deskAcct.keys.secret, [], []);
const no = quoter.notes.find((n) => n.kind === "Outcome");
assert.deepEqual([no?.aux, no?.amount], [1n, 20n], "the desk holds the 20 NO");
for (const n of quoter.notes.filter((n) => !n.spent)) assert.ok(inTree.has(deskV.commitmentOf(n)), `the desk's ${n.kind} note is in the tree`);
assert.deepEqual(await Promise.all([0, 1].map(async (i) => BigInt(await desk.getFunction("outstanding")(MKT, i)))), [20n, 20n]);

// a sell of 5 YES into another call, taken back before it: the shares come back
const sellCall = await scheduleOutcomeCall(k, MKT, (await L.now()) + 600);
await user.placeOutcome(DESK, sellCall, { side: 0, buy: false, qty: 5n, limitUsd: 500_000n });
await sync();
assert.deepEqual(held(), [[0, 15n]], "15 left while 5 rest in the sell");
await user.takeBackOutcome(DESK, user.outcomeOrders.find((o) => o.id === sellCall)!);
await appendQueued(tree);
await sync();
assert.equal(user.outcomeOrders.find((o) => o.id === sellCall)?.status, "cancelled");
assert.deepEqual(held().map(String).sort(), ["0,15", "0,5"], "the 5 came back");

// resolution: HyperCore settled YES
assert.deepEqual((await resolveDue(k)).filter((x) => x.market === MKT), [], "nothing before HyperCore settles");
settledAt = 1_000_000n;
assert.deepEqual((await resolveDue(k)).filter((x) => x.market === MKT), [{ market: MKT, proposed: 1_000_000n }]);
assert.deepEqual((await resolveDue(k)).filter((x) => x.market === MKT), [], "the veto window");
await L.warp(3 * 86_400 + 1);
k.since = 0; // every call: one still open (an earlier run's) is voided at its pin, as the proposal blocks it
await pinDue(k);
const owed = 20n * 998_600n; // 20 YES at $1 less HyperCore's 0.14%
const first = await resolveDue(k);
assert.deepEqual(first.filter((x) => x.market === MKT), [{ market: MKT, movedToEvm: owed }], "the payout is moved to the buffer first");
// HyperCore's sendAsset lands a block later (for every market the keeper moved for: the buffer is shared)
let moved = first.reduce((a, x) => a + (x.movedToEvm ?? 0n), 0n);
let before = 0n;
for (let pass = 0; ; pass++) {
  assert.ok(pass < 4, "finalized within a few passes");
  await L.pay(DESK, moved);
  before = await L.balance(POOL);
  const r = await resolveDue(k);
  moved = r.reduce((a, x) => a + (x.movedToEvm ?? 0n), 0n);
  const mine = r.find((x) => x.market === MKT);
  if (mine?.finalized !== undefined) {
    assert.equal(mine.finalized, owed);
    const all = r.reduce((a, x) => a + (x.finalized ?? 0n), 0n); // an earlier run's markets may finalize in the same pass
    assert.equal((await L.balance(POOL)) - before, all, "the pool holds what the YES notes are owed");
    break;
  }
}
// the account claims its 20 YES: $19.972 of margin
for (const h of user.holdings.filter((h) => h.market === MKT)) await user.claimOutcome(DESK, h);
await appendQueued(tree);
const m0 = margin();
await sync();
assert.deepEqual(held(), [], "claimed");
assert.equal(margin(), m0 + owed, "paid as margin");
console.log(`outcome.check: ok (a lone YES buy filled at $0.60 against the desk's quote, 20 sets split, resolved YES, $${Number(owed) / 1e6} to the pool; the account found its order, its fill, its shares, a sell it took back, and its claim)`);
process.exit(0);

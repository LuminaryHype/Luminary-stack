// bun circuits_v2/local-run.ts [m1] [m2] [--rpc=url]: the V2 testnet run's P3, on a local chain while testnet tokens are
// out of reach. Against a deployment made by contracts/script/DeployV2.s.sol (deployments/<chain>-v2.json; M2 also needs
// contracts/script/LocalSetupV2.s.sol's test market), every step builds its witness from what it reads back from the
// chain, proves it here (bb.js, or bb natively in WSL for the settlement shards; the deployed verifiers' EVM target) and
// sends it as a real transaction. Appends every transaction hash to docs/v2-local-run.json. Uses anvil's public dev keys
// only. HyperCore is not on a local chain: its items wait for the testnet (P2).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { Barretenberg, UltraHonkBackend } from "@aztec/bb.js";
import { AbiCoder, Contract, HDNodeWallet, JsonRpcProvider, keccak256, Mnemonic, NonceManager, ZeroAddress } from "ethers";
import { BATCH, DEPTH, FIELD, blind, hex, nullifier, ownerPub, pathOf, ready, rootOf, treeUpdateInputs } from "../src/shielded/protocol";
import { type CallV2, type OrderV2, shardCall } from "../src/shielded/v2/clearing";
import { NOTE_KIND, noteV2 } from "../src/shielded/v2/notes";
import { type OwnedNote, V2Account } from "../src/shielded/v2/sdk";
import { proveShards } from "./prove-shards";

const args = process.argv.slice(2);
const RPC = args.find((a) => a.startsWith("--rpc="))?.slice(6) ?? "http://127.0.0.1:8545";
const STEPS = args.filter((a) => !a.startsWith("--"));
const run = (m: string) => STEPS.length === 0 || STEPS.includes(m);
const provider = new JsonRpcProvider(RPC, undefined, { pollingInterval: 100 });
const chainId = (await provider.getNetwork()).chainId;
const D = JSON.parse(readFileSync(`contracts/deployments/${chainId}-v2.json`, "utf8")) as Record<string, string>;
// anvil's dev accounts, derived from its public test mnemonic (no key literal here): 0 deployed everything, 1 is a
// second user. Local chains only: refuse anything else, since everyone knows these keys.
if (chainId !== 31337n) throw new Error("local-run uses anvil's public dev accounts: local chains (31337) only");
const ANVIL = Mnemonic.fromPhrase("test test test test test test test test test test test junk");
const A = new NonceManager(HDNodeWallet.fromMnemonic(ANVIL, "m/44'/60'/0'/0/0").connect(provider));
const B = new NonceManager(HDNodeWallet.fromMnemonic(ANVIL, "m/44'/60'/0'/0/1").connect(provider));
const addrA = await A.getAddress();
const addrB = await B.getAddress();

await ready();
const api = await Barretenberg.new({ threads: 8 });
const compiled: Record<string, CompiledCircuit> = {};
const toInput = (v: unknown): unknown =>
  typeof v === "bigint" || typeof v === "number" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(toInput) : v;
async function prove(path: string, inputs: Record<string, unknown>) {
  compiled[path] ??= JSON.parse(readFileSync(path, "utf8")) as CompiledCircuit;
  const c = compiled[path]!;
  const { witness } = await new Noir(c).execute(Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, toInput(v)])) as InputMap);
  const { proof } = await new UltraHonkBackend(c.bytecode, api).generateProof(witness, { verifierTarget: "evm" });
  return proof;
}
const v2 = (pkg: string) => `circuits_v2/target/${pkg}.json`;
const addr = (x: bigint) => "0x" + x.toString(16).padStart(40, "0");

const LOG = process.env.LOCAL_RUN_LOG ?? "docs/v2-local-run.json"; // one record per chain: a fresh chain gets its own file
const record = existsSync(LOG) ? (JSON.parse(readFileSync(LOG, "utf8")) as { steps: { part: string; step: string; tx: string; gas: string }[] }) : { steps: [] };
let part = "";
async function send(step: string, p: Promise<{ wait: () => Promise<{ hash: string; gasUsed: bigint; status: number | null } | null> }>) {
  const r = (await (await p).wait())!;
  if (r.status !== 1) throw new Error(`${step}: reverted`);
  record.steps.push({ part, step, tx: r.hash, gas: r.gasUsed.toString() });
  writeFileSync(LOG, JSON.stringify({ chainId: Number(chainId), deployment: D, steps: record.steps }, null, 2) + "\n");
  console.log(`  ✓ ${step} (${r.gasUsed.toLocaleString("en")} gas) ${r.hash}`);
}

const ERC20 = ["function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"];
const TX = "tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 released, uint256 fee, address to, address relayer)";
const POOL = [
  "function deposit(uint8,address,uint256,bytes32,bytes) payable",
  "function depositLabel(address) view returns (uint256)",
  "function advanceTree(uint256,bytes32,bytes)",
  `function transact(${TX},bytes,bytes)`,
  `function ragequit(${TX},uint256,bytes,bytes)`,
  "function root() view returns (bytes32)",
  "function treeSize() view returns (uint256)",
  "function spent(bytes32) view returns (bool)",
  "function commitments(uint256) view returns (bytes32)",
  "function schedule(uint32,uint64) returns (uint256)",
  "function placementContext(uint256,address,uint256,bytes32) view returns (bytes32)",
  "function placeOrder(uint256,tuple(bytes32 root, bytes32 nullifier, bytes32 feeNullifier, bytes32 change, bytes32 feeChange, bytes32 commitment, address relayer, uint256 fee, bytes32 aspRoot),bytes,bytes)",
  "function pin(uint256)",
  "function settleBatch(uint256,tuple(uint256 pStar, uint256 crossedQty, bytes32 feeNote, bool roll, uint256 excluded, tuple(bytes32[64] fills, bytes32[64] residuals, bool[64] rolls, bytes32 stateOut)[] shards),bytes[],uint256,bytes)",
  "function minLock(address) view returns (uint256)",
  "event CallScheduled(uint256 indexed id, uint32 indexed marketId, uint64 callTime)",
  "event CallSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, uint256 excluded, bytes notes)",
];
const REGISTRY = [
  "function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))",
];
const usdc = new Contract(D.usdc!, ERC20, A);
const pool = new Contract(D.PoolV2H!, POOL, A);
const abi = AbiCoder.defaultAbiCoder();
const context = (to: string, relayer = ZeroAddress, fee = 0n) =>
  BigInt(keccak256(abi.encode(["uint256", "address", "address", "address", "uint256"], [chainId, D.PoolV2H, to, relayer, fee]))) % FIELD;
const zeroPath = () => Array<bigint>(DEPTH).fill(0n);
const ASSET = NOTE_KIND.Asset;
const U = 1_000_000n;

/** The pool's appended leaves, read from the chain (its root is checked); the queue behind them is read on demand. */
const leaves: bigint[] = [];
const leavesH = leaves;
const size0 = Number(await pool.treeSize!());
for (let i = 0; i < size0; i++) leaves.push(BigInt(await pool.commitments!(i)));
if (rootOf(leaves) !== BigInt(await pool.root!())) throw new Error("the tree read from the chain does not give its root");
async function queued(p = pool, l = leaves) {
  const q: bigint[] = [];
  for (let i = l.length; ; i++) {
    try {
      q.push(BigInt(await p.commitments!(i)));
    } catch {
      return q;
    }
  }
}
/** Appends everything queued, BATCH at a time (tree_update proofs), each new root checked against the chain's. */
async function advance(step: string, p = pool, l = leaves) {
  const q = await queued(p, l);
  for (let k = 0; k < q.length; k += BATCH) {
    const add = q.slice(k, k + BATCH);
    const size = l.length;
    l.push(...add);
    const t = treeUpdateInputs(l, size, add.length);
    const proof = await prove("circuits/target/tree_update.json", t as unknown as Record<string, unknown>);
    await send(`${step}: ${add.length} leaves (tree_update proof)`, p.advanceTree!(add.length, hex(t.new_root), proof));
    if (BigInt(await p.root!()) !== rootOf(l)) throw new Error("the chain's root is not the one rebuilt here");
  }
}

/** A deposit from A into a note owned by `owner` (deposit_v2 proof); returns the note with its label. */
async function deposit(step: string, token: string, amount: bigint, owner: bigint, blinding: bigint, p = pool) {
  const label = BigInt(await p.depositLabel!(addrA));
  const note = noteV2(ASSET, BigInt(token), amount, 0n, owner, blinding, label);
  const proof = await prove(v2("deposit_v2"), { owner, blinding, commitment: note, kind: ASSET, asset: BigInt(token), amount, label });
  await send(step, p.deposit!(ASSET, token, amount, hex(note), proof));
  return { note, label };
}

/** transact_v2: `secret` spends up to two notes of `asset` (label `label`) into two, releasing `released` to `to`. */
async function spend(o: {
  secret: bigint;
  asset: bigint;
  label: bigint;
  ins: { amount: bigint; blinding: bigint; leaf: number }[];
  outs: { owner: bigint; amount: bigint; blinding: bigint }[];
  released: bigint;
  to: string;
  publicLabel?: bigint;
  dummy: bigint;
  tree?: bigint[]; // the pool's leaves (default: PoolV2H's)
  ctx?: bigint; // the proof's context (default: the pool transact context for `to`)
}) {
  const leaves = o.tree ?? leavesH;
  const n = (owner: bigint, amount: bigint, blinding: bigint) => noteV2(ASSET, o.asset, amount, 0n, owner, blinding, o.label);
  const me = ownerPub(o.secret);
  const ins = [...o.ins];
  while (ins.length < 2) ins.push({ amount: 0n, blinding: o.dummy, leaf: 0 });
  const notes = ins.map((x) => n(me, x.amount, x.blinding));
  ins.forEach((x, i) => {
    if (x.amount !== 0n && leaves[x.leaf] !== notes[i]) throw new Error(`the note is not at leaf ${x.leaf}`);
  });
  const nullifiers = ins.map((x, i) => nullifier(o.secret, notes[i]!, BigInt(x.leaf)));
  const outputs = o.outs.map((x) => n(x.owner, x.amount, x.blinding));
  const root = rootOf(leaves);
  const proof = await prove(v2("transact_v2"), {
    secret: o.secret, label: o.label, in_amounts: ins.map((x) => x.amount), in_blindings: ins.map((x) => x.blinding), in_indexes: ins.map((x) => x.leaf),
    in_paths: ins.map((x) => (x.amount !== 0n ? pathOf(leaves, x.leaf) : zeroPath())), out_owners: o.outs.map((x) => x.owner),
    out_amounts: o.outs.map((x) => x.amount), out_blindings: o.outs.map((x) => x.blinding), asp_index: 0, asp_path: zeroPath(), root, asp_root: 0n,
    spent: nullifiers, outputs, kind: ASSET, asset: o.asset, released: o.released, fee: 0n, context: o.ctx ?? context(o.to), public_label: o.publicLabel ?? 0n,
  });
  const t = { root: hex(root), aspRoot: hex(0n), nullifiers: nullifiers.map(hex), outputs: outputs.map(hex), kind: ASSET, asset: addr(o.asset), released: o.released, fee: 0n, to: o.to, relayer: ZeroAddress };
  return { t, proof, outputs, nullifiers };
}

console.log(`V2 local run on chain ${chainId} (${RPC})`);
await (await usdc.approve!(D.PoolV2H, 2n ** 255n)).wait();

// ── M1: deposit, private send, withdrawal, ragequit on PoolV2 ─────────────────────────────────────────────────────────
if (run("m1")) {
  part = "M1";
  console.log("M1: deposit, private send, withdrawal, ragequit");
  const [sA, sB] = [7001n, 7002n];
  const [oA, oB] = [ownerPub(sA), ownerPub(sB)];
  const tok = BigInt(D.usdc!);
  const [a0, b0, p0] = [BigInt(await usdc.balanceOf!(addrA)), BigInt(await usdc.balanceOf!(addrB)), BigInt(await usdc.balanceOf!(D.PoolV2H))];
  const dep = await deposit("deposit 100 tUSDC (deposit_v2 proof)", D.usdc!, 100n * U, oA, 11n);
  await advance("append the deposit");
  const leafOf = (note: bigint) => leaves.indexOf(note);

  // A sends 30 privately to B and keeps 70: nothing leaves the pool, nothing public says who or how much
  const s1 = await spend({ secret: sA, asset: tok, label: dep.label, ins: [{ amount: 100n * U, blinding: 11n, leaf: leafOf(dep.note) }], outs: [{ owner: oB, amount: 30n * U, blinding: 21n }, { owner: oA, amount: 70n * U, blinding: 22n }], released: 0n, to: ZeroAddress, dummy: 555n });
  await send("private send: 30 to B, 70 change (transact_v2 proof)", pool.transact!(s1.t, s1.proof, "0x"));
  await advance("append both outputs");

  // B withdraws its 30 to its own address
  const wB = await spend({ secret: sB, asset: tok, label: dep.label, ins: [{ amount: 30n * U, blinding: 21n, leaf: leafOf(s1.outputs[0]!) }], outs: [{ owner: oB, amount: 0n, blinding: 31n }, { owner: oB, amount: 0n, blinding: 32n }], released: 30n * U, to: addrB, dummy: 556n });
  await send("B withdraws 30 to its address (transact_v2 proof)", pool.transact!(wB.t, wB.proof, "0x"));
  await advance("append B's empty outputs");

  // A ragequits its 70 of change back to the depositing address, the deposit's label public
  let k = 0n; // the deposit's nonce: the one whose label it carries
  for (; ; k++) {
    const l = BigInt(keccak256(abi.encode(["uint256", "address", "address", "uint256"], [chainId, D.PoolV2H, addrA, k]))) % FIELD;
    if ((l < 2n ? l + 2n : l) === dep.label) break;
  }
  const rq = await spend({ secret: sA, asset: tok, label: dep.label, ins: [{ amount: 70n * U, blinding: 22n, leaf: leafOf(s1.outputs[1]!) }], outs: [{ owner: oA, amount: 0n, blinding: 41n }, { owner: oA, amount: 0n, blinding: 42n }], released: 70n * U, to: addrA, publicLabel: dep.label, dummy: 557n });
  await send(`A ragequits its 70 (transact_v2 proof, deposit ${k}'s label public)`, pool.ragequit!(rq.t, k, rq.proof, "0x"));

  const [a1, b1, p1] = [BigInt(await usdc.balanceOf!(addrA)), BigInt(await usdc.balanceOf!(addrB)), BigInt(await usdc.balanceOf!(D.PoolV2H))];
  if (b1 - b0 !== 30n * U) throw new Error(`B received ${b1 - b0}, not 30`);
  if (a0 - a1 !== 30n * U) throw new Error("A is not down exactly the 30 it sent");
  if (p1 !== p0) throw new Error("the pool does not hold what it held before");
  for (const x of [...s1.nullifiers, ...wB.nullifiers, ...rq.nullifiers]) if (!(await pool.spent!(hex(x)))) throw new Error("a nullifier is not spent");
  console.log("  M1 ok: B received 30, A got its 70 back, the pool holds what it held before, every nullifier is spent");
}

// ── M2: a spot call of `COUNT` orders (70: 2 shards; 256: the full 4), settled in one transaction ─────────────────────
/** Clears pinned call `id` with the reference engine, proves each shard with bb (WSL), settles it and appends the outputs. */
async function settleSpot(id: bigint, orders: OrderV2[], CALL: CallV2, leaveOut: number[] = []) {
  // clear with the reference engine, then prove each 64-order shard with bb natively (WSL), as circuits_v2/call.fixture.ts
  // slots the scheduler leaves out (their sealed copy would not open): they clear as empty and stay reclaimable
  const mask = leaveOut.reduce((m, i) => m | (1n << BigInt(i)), 0n);
  const call = shardCall(orders.map((o, i) => (leaveOut.includes(i) ? null : o)), CALL);
  const COUNT = orders.length;
  const t0 = Date.now();
  const proofs = await proveShards(call.shards);
  console.log(`  ✓ ${call.shards.length} shard proofs (auction_clear_v2, bb) in ${Math.round((Date.now() - t0) / 1000)} s`);
  const batch = {
    pStar: call.pStar,
    crossedQty: call.volume,
    feeNote: hex(call.shards.at(-1)!.fee_note),
    roll: false,
    excluded: mask,
    shards: call.shards.map((s) => ({ fills: s.fills.map(hex), residuals: s.residuals.map(hex), rolls: s.rolls, stateOut: hex(s.state_out) })),
  };
  await send(`settle call ${id}: ${COUNT} orders, ${call.shards.length} shards, one transaction (auction_clear_v2 proofs)`, pool.settleBatch!(id, batch, proofs, 0n, "0x"));
  await advance("append the fills, refunds and fee note");
  return { call, batch };
}

async function spotCall(COUNT: number, leaveOut: number[] = []) {
  console.log(`${part}: a ${COUNT}-order spot call in ${Math.ceil(COUNT / 64)} shards`);
  const registry = new Contract(D.MarketRegistry!, REGISTRY, provider);
  const m = await registry.market!(1);
  if (!m.listed) throw new Error("market 1 is not listed: run contracts/script/LocalSetupV2.s.sol first");
  const ueth = new Contract(m.asset as string, ERC20, A);
  await (await ueth.approve!(D.PoolV2H, 2n ** 255n)).wait();
  const UETH = BigInt(m.asset as string);
  const TOK = BigInt(D.usdc!);
  const UNIT = BigInt(m.unit);
  const CALL: CallV2 = { asset: UETH, unit: UNIT, quoteToken: TOK, quoteUnit: 1n, refUsd: 250_000_000n, capBps: BigInt(m.bandBps), quoteUsd: 1_000_000n, feeBps: 5n, feeOwner: 424242n, feeBlinding: 777n, rollAllowed: false };

  // 70 traders: alternating buys and sells across the band (as circuits_v2/call.fixture.ts), each from its own note
  const traders = Array.from({ length: COUNT }, (_, i) => {
    const buy = i % 2 === 0;
    const qty = 1_000_000n + BigInt(i) * 7_919n;
    const limitUsd = (buy ? 246_000_000n : 244_000_000n) + BigInt(i % 9) * 1_000_000n;
    const lock = buy ? (qty * limitUsd * 101n) / 100n / 1_000_000n + 1n : qty;
    return { secret: BigInt(COUNT) * 100_000n + BigInt(i), salt: BigInt(COUNT) * 1_000_000n + BigInt(i), buy, qty, limitUsd, lock, amount: buy ? lock : lock * UNIT, blinding: 60_000n + BigInt(i) };
  });
  const notes: { note: bigint; label: bigint }[] = [];
  for (const [i, t] of traders.entries()) notes.push(await deposit(`deposit ${i + 1}/${COUNT}: ${t.buy ? "tUSDC" : "tUETH"} (deposit_v2 proof)`, t.buy ? D.usdc! : (m.asset as string), t.amount, ownerPub(t.secret), t.blinding));
  await advance("append the deposits");

  const now = (await provider.getBlock("latest"))!.timestamp;
  const callTime = BigInt(now + 7200); // room to place every order (each takes a proof); the clock jumps to it below
  const id = BigInt(await pool.schedule!.staticCall(1, callTime)); // the id the call gets
  const sched = await (await pool.schedule!(1, callTime)).wait();
  record.steps.push({ part, step: `schedule call ${id}`, tx: sched.hash, gas: sched.gasUsed.toString() });
  console.log(`  ✓ schedule call ${id} ${sched.hash}`);

  const sealedHash = keccak256("0x");
  const ctx = BigInt(await pool.placementContext!(id, ZeroAddress, 0n, sealedHash));
  const minLock: [bigint, bigint] = [BigInt(await pool.minLock!(m.asset)), BigInt(await pool.minLock!(D.usdc))];
  const orders: OrderV2[] = [];
  for (const [i, t] of traders.entries()) {
    const owned: OwnedNote = { kind: "Asset", asset: t.buy ? TOK : UETH, amount: t.amount, aux: 0n, blinding: t.blinding, label: notes[i]!.label, leaf: leaves.indexOf(notes[i]!.note) };
    const w = new V2Account(t.secret, leaves, [owned]).spotOrder({ asset: UETH, unit: UNIT, quoteToken: TOK, quoteUnit: 1n, buy: t.buy, qty: t.qty, limitUsd: t.limitUsd, lock: t.lock, salt: t.salt, minLock, context: ctx });
    const proof = await prove(v2(w.circuit), w.inputs);
    const p = { root: hex(rootOf(leaves)), nullifier: hex(w.spent), feeNullifier: hex(0n), change: hex(w.change), feeChange: hex(0n), commitment: hex(w.commitment), relayer: ZeroAddress, fee: 0n, aspRoot: hex(0n) };
    await send(`order ${i + 1}/${COUNT}: ${t.buy ? "buy" : "sell"} (order_validity_v2 proof)`, pool.placeOrder!(id, p, proof, "0x"));
    orders.push({ owner: ownerPub(t.secret), salt: t.salt, buy: t.buy, qty: t.qty, hasLimit: true, limitUsd: t.limitUsd, roll: false, rollsLeft: 0n, lock: t.lock, label: notes[i]!.label });
  }

  await provider.send("evm_setNextBlockTimestamp", [Number(callTime)]);
  await provider.send("evm_mine", []);
  // the mock feed's answer is as old as its last push: refresh it at the call time, as a price keeper would
  await send("refresh the mock UETH price ($250)", new Contract(m.feed as string, ["function push(int256)"], A).push!(250n * 10n ** 8n));
  await send(`pin call ${id} at the reference price`, pool.pin!(id));

  const { call, batch } = await settleSpot(id, orders, CALL, leaveOut);

  // a buyer's fill is a real note: it withdraws its UETH
  const i = call.filled.findIndex((q, j) => q > 0n && traders[j]!.buy);
  const t = traders[i]!;
  const got = call.filled[i]! * UNIT;
  const w = await spend({ secret: t.secret, asset: UETH, label: notes[i]!.label, ins: [{ amount: got, blinding: blind(t.salt, 0n), leaf: leaves.indexOf(BigInt(batch.shards[Math.floor(i / 64)]!.fills[i % 64]!)) }], outs: [{ owner: ownerPub(t.secret), amount: 0n, blinding: 91n }, { owner: ownerPub(t.secret), amount: 0n, blinding: 92n }], released: got, to: addrB, dummy: 93n });
  const before = BigInt(await ueth.balanceOf!(addrB));
  await send(`buyer ${i + 1} withdraws its filled UETH (transact_v2 proof)`, pool.transact!(w.t, w.proof, "0x"));
  if (BigInt(await ueth.balanceOf!(addrB)) - before !== got) throw new Error("the filled UETH did not arrive");
  console.log(`  ${part} ok: p* ${Number(call.pStar) / 1e6} USD, ${Number(call.volume) / 1e6} UETH crossed, ${call.filled.filter((q) => q > 0n).length} of ${COUNT} orders filled; a buyer withdrew its fill`);
}
// ── M2 (recurring): one buy set up once for the next 4 calls, all proven up front, placed by a keeper call by call ────
if (run("m2r")) {
  part = "M2 (recurring)";
  const N = 4;
  console.log(`${part}: a recurring buy across ${N} calls`);
  const { recurringOrders, splitSteps } = await import("../src/shielded/v2/recurring");
  const registry = new Contract(D.MarketRegistry!, REGISTRY, provider);
  const m = await registry.market!(1);
  if (!m.listed) throw new Error("market 1 is not listed: run contracts/script/LocalSetupV2.s.sol first");
  await (await new Contract(m.asset as string, ERC20, A).approve!(D.PoolV2H, 2n ** 255n)).wait();
  const UETH = BigInt(m.asset as string);
  const TOK = BigInt(D.usdc!);
  const UNIT = BigInt(m.unit);
  const CALL: CallV2 = { asset: UETH, unit: UNIT, quoteToken: TOK, quoteUnit: 1n, refUsd: 250_000_000n, capBps: BigInt(m.bandBps), quoteUsd: 1_000_000n, feeBps: 5n, feeOwner: 424242n, feeBlinding: 777n, rollAllowed: false };
  const minLock: [bigint, bigint] = [BigInt(await pool.minLock!(m.asset)), BigInt(await pool.minLock!(D.usdc))];

  // the terms, every call: buy 0.1 UETH at most $252
  const qty = 100_000n;
  const limitUsd = 252_000_000n;
  const lock = (qty * limitUsd * 101n) / 100n / 1_000_000n + 1n;
  const terms = { asset: UETH, unit: UNIT, quoteToken: TOK, quoteUnit: 1n, buy: true, qty, limitUsd, lock, minLock, salt: 4242n };
  const sR = 9701n;
  const oR = ownerPub(sR);

  // 1. one note for all four calls, then split into one note a call (an order spends a whole note)
  const dep = await deposit(`deposit ${N} calls' worth of tUSDC in one note (deposit_v2 proof)`, D.usdc!, lock * BigInt(N), oR, 11n);
  await advance("append the deposit");
  const plan = splitSteps(lock * BigInt(N), lock, N);
  const mine: OwnedNote[] = [];
  let cur = { amount: lock * BigInt(N), blinding: 11n, note: dep.note };
  for (const [k, step] of plan.steps.entries()) {
    const b0 = 300n + BigInt(k) * 2n;
    const s = await spend({ secret: sR, asset: TOK, label: dep.label, ins: [{ amount: step.spend, blinding: cur.blinding, leaf: leaves.indexOf(cur.note) }], outs: [{ owner: oR, amount: step.outs[0], blinding: b0 }, { owner: oR, amount: step.outs[1], blinding: b0 + 1n }], released: 0n, to: ZeroAddress, dummy: 500n + BigInt(k) });
    await send(`split ${k + 1}/${plan.steps.length}: one call's lock off the note (transact_v2 proof, to itself)`, pool.transact!(s.t, s.proof, "0x"));
    await advance("append the split");
    mine.push({ kind: "Asset", asset: TOK, amount: step.outs[0], aux: 0n, blinding: b0, label: dep.label, leaf: leaves.indexOf(s.outputs[0]!) });
    cur = { amount: step.outs[1], blinding: b0 + 1n, note: s.outputs[1]! };
  }
  mine.push({ kind: "Asset", asset: TOK, amount: cur.amount, aux: 0n, blinding: cur.blinding, label: dep.label, leaf: leaves.indexOf(cur.note) });

  // 2. the next four calls, scheduled 10 minutes apart
  const now = (await provider.getBlock("latest"))!.timestamp;
  const times = Array.from({ length: N }, (_, k) => BigInt(now + 7200 + k * 600));
  const calls: { id: bigint; context: bigint; time: bigint }[] = [];
  for (const time of times) {
    const id = BigInt(await pool.schedule!.staticCall(1, time));
    await send(`schedule call ${id}`, pool.schedule!(1, time));
    calls.push({ id, context: BigInt(await pool.placementContext!(id, ZeroAddress, 0n, keccak256("0x"))), time });
  }

  // 3. all four sealed orders proven now, each from its own note and bound to its call: the standing order
  const t0 = Date.now();
  const built = recurringOrders(sR, leaves, mine, calls, terms);
  const standing: { id: bigint; time: bigint; placement: Record<string, unknown>; proof: Uint8Array; order: OrderV2 }[] = [];
  for (const [k, w] of built.entries()) {
    const proof = await prove(v2(w.circuit), w.inputs);
    const note = mine.find((n) => BigInt(w.inputs.leaf_index as bigint) === BigInt(n.leaf))!;
    standing.push({
      id: calls[k]!.id,
      time: calls[k]!.time,
      placement: { root: hex(w.inputs.root as bigint), nullifier: hex(w.spent), feeNullifier: hex(0n), change: hex(w.change), feeChange: hex(0n), commitment: hex(w.commitment), relayer: ZeroAddress, fee: 0n, aspRoot: hex(0n) },
      proof,
      order: { owner: oR, salt: w.inputs.salt as bigint, buy: true, qty, hasLimit: true, limitUsd, roll: false, rollsLeft: 0n, lock, label: note.label },
    });
  }
  console.log(`  ✓ ${N} sealed orders proven up front in ${((Date.now() - t0) / 1000).toFixed(1)} s, handed to the keeper (proofs only: nothing to open them)`);

  // sellers for each call, so every recurring buy can cross: one tUETH note each, appended now
  const sellers: { secret: bigint; note: bigint; label: bigint }[] = [];
  for (let k = 0; k < N; k++) {
    const s = 9800n + BigInt(k);
    const d = await deposit(`seller ${k + 1}: deposit 0.1 tUETH (deposit_v2 proof)`, m.asset as string, qty * UNIT, ownerPub(s), 21n + BigInt(k));
    sellers.push({ secret: s, ...d });
  }
  await advance("append the sellers' deposits");

  // 4. call by call: the keeper (another account) places the next standing order, a seller sells, the call settles
  const keeper = new Contract(D.PoolV2H!, POOL, B);
  let bought = 0n;
  for (const [k, o] of standing.entries()) {
    // the keeper cannot move an order to another call: its proof is bound to its own call's context
    const other = standing[(k + 1) % N]!.id;
    let moved = false;
    try {
      await keeper.placeOrder!.staticCall(other, o.placement, o.proof, "0x");
      moved = true;
    } catch {}
    if (moved) throw new Error(`recurring order ${k + 1} could be placed in call ${other}`);
    await send(`keeper places recurring order ${k + 1}/${N} in call ${o.id} (its proof, made up front)`, keeper.placeOrder!(o.id, o.placement, o.proof, "0x"));
    const sl = sellers[k]!;
    const ctx = BigInt(await pool.placementContext!(o.id, ZeroAddress, 0n, keccak256("0x")));
    const owned: OwnedNote = { kind: "Asset", asset: UETH, amount: qty * UNIT, aux: 0n, blinding: 21n + BigInt(k), label: sl.label, leaf: leaves.indexOf(sl.note) };
    const sellSalt = 7700n + BigInt(k);
    const w = new V2Account(sl.secret, leaves, [owned]).spotOrder({ asset: UETH, unit: UNIT, quoteToken: TOK, quoteUnit: 1n, buy: false, qty, limitUsd: 248_000_000n, lock: qty, salt: sellSalt, minLock, context: ctx });
    const p = { root: hex(rootOf(leaves)), nullifier: hex(w.spent), feeNullifier: hex(0n), change: hex(w.change), feeChange: hex(0n), commitment: hex(w.commitment), relayer: ZeroAddress, fee: 0n, aspRoot: hex(0n) };
    await send(`seller ${k + 1} sells 0.1 tUETH in call ${o.id} (order_validity_v2 proof)`, pool.placeOrder!(o.id, p, await prove(v2(w.circuit), w.inputs), "0x"));
    await provider.send("evm_setNextBlockTimestamp", [Number(o.time)]);
    await provider.send("evm_mine", []);
    await send("refresh the mock UETH price ($250)", new Contract(m.feed as string, ["function push(int256)"], A).push!(250n * 10n ** 8n));
    await send(`pin call ${o.id}`, pool.pin!(o.id));
    const sellOrder: OrderV2 = { owner: ownerPub(sl.secret), salt: sellSalt, buy: false, qty, hasLimit: true, limitUsd: 248_000_000n, roll: false, rollsLeft: 0n, lock: qty, label: sl.label };
    const { call, batch } = await settleSpot(o.id, [o.order, sellOrder], CALL);
    if (call.filled[0]! === 0n) throw new Error(`recurring order ${k + 1} did not fill`);
    const fill = BigInt(batch.shards[0]!.fills[0]!);
    if (!leaves.includes(fill)) throw new Error("the recurring buy's fill note is not in the tree");
    bought += call.filled[0]!;
    console.log(`    call ${o.id}: p* $${Number(call.pStar) / 1e6}, the recurring buy got ${Number(call.filled[0]!) / 1e6} UETH as a new private note`);
  }
  console.log(`  ${part} ok: set up once, ${N} sealed orders placed by a keeper in ${N} calls, ${Number(bought) / 1e6} UETH bought in all`);
}

// ── claim links: send USDC as a link, claimed by another account; one claim only; the sender can take a link back ─────
if (run("claim")) {
  part = "Claim links";
  console.log(`${part}: send, claim, and take back`);
  const { claimWitness, fromLink, linkNote, linkSecret, toLink } = await import("../src/shielded/v2/claim");
  const tok = BigInt(D.usdc!);
  const sS = 9901n; // the sender
  const sR = 9902n; // the receiver, on another account (B)
  const usdcB = new Contract(D.usdc!, ERC20, provider);
  const asTx = (w: ReturnType<typeof claimWitness>) => ({ root: hex(w.root), aspRoot: hex(0n), nullifiers: w.spent.map(hex), outputs: w.outputs.map(hex), kind: ASSET, asset: D.usdc, released: w.released, fee: 0n, to: w.to, relayer: ZeroAddress });

  // the sender shields 30 and sends 20 as a link: a private transfer to a fresh key, the key in the link's fragment
  const dep = await deposit("sender deposits 30 tUSDC (deposit_v2 proof)", D.usdc!, 30n * U, ownerPub(sS), 11n);
  await advance("append the deposit");
  const link1 = { v: 1 as const, chainId: Number(chainId), pool: D.PoolV2H!, asset: tok, amount: 20n * U, label: dep.label, secret: linkSecret() };
  const send1 = await spend({ secret: sS, asset: tok, label: dep.label, ins: [{ amount: 30n * U, blinding: 11n, leaf: leaves.indexOf(dep.note) }], outs: [{ owner: ownerPub(link1.secret), amount: 20n * U, blinding: (await import("../src/shielded/protocol")).blind(link1.secret, 1n) }, { owner: ownerPub(sS), amount: 10n * U, blinding: 12n }], released: 0n, to: ZeroAddress, dummy: 555n });
  if (send1.outputs[0] !== linkNote(link1)) throw new Error("the sent note is not the link's");
  await send("send 20 tUSDC as a link (transact_v2 proof: a private transfer to the link's key)", pool.transact!(send1.t, send1.proof, "0x"));
  await advance("append the link note");
  const url = toLink("https://useluminaries.com/v2", link1);
  console.log(`    link: ${url.slice(0, 48)}… (key only after #)`);

  // the receiver opens it on another account and claims into its own private balance
  const opened = fromLink(url);
  const claim = claimWitness(opened, leaves, leaves.indexOf(linkNote(opened)), { owner: ownerPub(sR) });
  const claimProof = await prove(v2("transact_v2"), claim.inputs);
  await send("receiver claims the link into its private balance (transact_v2 proof, sent from another account)", new Contract(D.PoolV2H!, POOL, B).transact!(asTx(claim), claimProof, "0x"));
  await advance("append the claimed note");
  // a second claim of the same link (even to a wallet) is refused: its note is spent
  const again = claimWitness(opened, leaves, leaves.indexOf(linkNote(opened)), { address: addrB });
  let twice = false;
  try {
    await pool.transact!.staticCall(asTx(again), await prove(v2("transact_v2"), again.inputs), "0x");
    twice = true;
  } catch {}
  if (twice) throw new Error("a link was claimable twice");
  // the receiver's note is real: it withdraws the 20 to its wallet
  const b0 = BigInt(await usdcB.balanceOf!(addrB));
  const w = await spend({ secret: sR, asset: tok, label: dep.label, ins: [{ amount: 20n * U, blinding: (await import("../src/shielded/protocol")).blind(link1.secret, 2n), leaf: leaves.indexOf(claim.claimed) }], outs: [{ owner: ownerPub(sR), amount: 0n, blinding: 31n }, { owner: ownerPub(sR), amount: 0n, blinding: 32n }], released: 20n * U, to: addrB, dummy: 33n });
  await send("receiver withdraws the claimed 20 to its wallet (transact_v2 proof)", pool.transact!(w.t, w.proof, "0x"));
  if (BigInt(await usdcB.balanceOf!(addrB)) - b0 !== 20n * U) throw new Error("the claimed 20 did not arrive");
  await advance("append the withdrawal's outputs");

  // a second link of the sender's other 10, taken back by the sender before anyone claims it
  const link2 = { ...link1, amount: 10n * U, secret: linkSecret() };
  const send2 = await spend({ secret: sS, asset: tok, label: dep.label, ins: [{ amount: 10n * U, blinding: 12n, leaf: leaves.indexOf(send1.outputs[1]!) }], outs: [{ owner: ownerPub(link2.secret), amount: 10n * U, blinding: (await import("../src/shielded/protocol")).blind(link2.secret, 1n) }, { owner: ownerPub(sS), amount: 0n, blinding: 13n }], released: 0n, to: ZeroAddress, dummy: 556n });
  await send("send the other 10 as a second link", pool.transact!(send2.t, send2.proof, "0x"));
  await advance("append the second link note");
  const a0 = BigInt(await usdcB.balanceOf!(addrA));
  const back = claimWitness(link2, leaves, leaves.indexOf(linkNote(link2)), { address: addrA });
  await send("sender takes the unclaimed link back to its wallet (the same key)", pool.transact!(asTx(back), await prove(v2("transact_v2"), back.inputs), "0x"));
  if (BigInt(await usdcB.balanceOf!(addrA)) - a0 !== 10n * U) throw new Error("the taken-back 10 did not arrive");
  const late = claimWitness(link2, leaves, leaves.indexOf(linkNote(link2)), { owner: ownerPub(sR) });
  let lateOk = false;
  try {
    await pool.transact!.staticCall(asTx(late), await prove(v2("transact_v2"), late.inputs), "0x");
    lateOk = true;
  } catch {}
  if (lateOk) throw new Error("a taken-back link was still claimable");
  console.log(`  ${part} ok: a 20 tUSDC link claimed by another account and withdrawn; a second claim refused; a 10 tUSDC link taken back by its sender, and claiming it after refused`);
}

if (run("m2")) {
  part = "M2";
  await spotCall(70);
}
if (run("m2e")) {
  part = "M2 (a slot left out)";
  await spotCall(8, [3]);
}
if (run("m2c")) {
  part = "M2 (192, the HyperEVM cap)";
  await spotCall(192);
}
if (run("m2x")) {
  part = "M2 (256)";
  await spotCall(256);
}

// ── M10: LUMI staking, a tier root, a perk claimed privately; an operator bond slashed ────────────────────────────────
if (run("m10")) {
  part = "M10";
  console.log("M10: stake, tier root, private perk claim, bond slash");
  const STAKING = [
    "function stake(uint256,uint64)",
    "function setTierKey(bytes32)",
    "function tierOf(address) view returns (uint8)",
    "function epochNow() view returns (uint256)",
    "function postRoot(uint256,bytes32,uint32)",
    "function rootOf(uint256) view returns (bytes32)",
  ];
  const PERKS = ["function claim(uint256,uint8,bytes32,bytes32,bytes)", "function perk(uint256) view returns (uint128)"];
  const BONDS = [
    "function bond(uint256)",
    "function requestUnbond(uint256)",
    "function bondOf(address) view returns (uint256)",
    "function proposeSlash(address,uint256,bytes32) returns (uint256)",
    "function executeSlash(uint256)",
  ];
  const { tierKey, tierRoot } = await import("../src/shielded/v2/tiers");
  const lumiA = new Contract(D.lumi!, ERC20, A);
  const lumiB = new Contract(D.lumi!, ERC20, B);
  const E18 = 10n ** 18n;
  const day = 86_400;
  // stay inside one epoch through the 6-hour challenge: start a fresh epoch if this one is near its end
  const ts = (await provider.getBlock("latest"))!.timestamp;
  const into = ts % (7 * day);
  if (into > 6 * day) {
    await provider.send("evm_increaseTime", [7 * day - into + 60]);
    await provider.send("evm_mine", []);
  }
  const stakingA = new Contract(D.LumiStaking!, STAKING, A);
  const stakingB = new Contract(D.LumiStaking!, STAKING, B);
  const [sA, sB] = [9001n, 9002n];
  await send("send B 2,000 test LUMI", lumiA.transfer!(addrB, 2_000n * E18));
  await send("A approves the staking contract", lumiA.approve!(D.LumiStaking, 2n ** 255n));
  await send("B approves the staking contract", lumiB.approve!(D.LumiStaking, 2n ** 255n));
  const now = (await provider.getBlock("latest"))!.timestamp;
  await send("A stakes 10,000 LUMI locked 30 days (tier 2)", stakingA.stake!(10_000n * E18, BigInt(now + 30 * day)));
  await send("B stakes 1,000 LUMI locked 30 days (tier 1)", stakingB.stake!(1_000n * E18, BigInt(now + 30 * day)));
  await send("A registers its tier key (a hash of its secret)", stakingA.setTierKey!(hex(tierKey(sA))));
  await send("B registers its tier key", stakingB.setTierKey!(hex(tierKey(sB))));
  const entries = [
    { key: tierKey(sA), tier: Number(await stakingA.tierOf!(addrA)) },
    { key: tierKey(sB), tier: Number(await stakingA.tierOf!(addrB)) },
  ];
  if (entries[0]!.tier !== 2 || entries[1]!.tier !== 1) throw new Error(`tiers ${entries.map((e) => e.tier)}, not 2 and 1`);
  const epoch = BigInt(await stakingA.epochNow!());
  await send(`relayer posts epoch ${epoch}'s tier root (2 leaves, by key)`, stakingA.postRoot!(epoch, hex(tierRoot(entries, epoch)), 2));
  if (BigInt(await stakingA.rootOf!(epoch)) !== 0n) throw new Error("the root is usable before its challenge window");
  await provider.send("evm_increaseTime", [6 * 3600 + 60]);
  await provider.send("evm_mine", []);
  if (BigInt(await stakingA.rootOf!(epoch)) !== tierRoot(entries, epoch)) throw new Error("the root is not usable after the challenge");

  // A claims the tier-2 perk without saying it is A: the proof shows a tier-2 leaf in the root, nothing else
  const perks = new Contract(D.TierPerks!, PERKS, A);
  const amount = BigInt(await perks.perk!(1)); // tier 2
  await send("fund the perk budget (10 tUSDC)", usdc.transfer!(D.TierPerks, 10n * U));
  const w = new V2Account(sA, [], []).tierClaim({ epoch, entries, minTier: 2, amount, quoteToken: BigInt(D.usdc!), quoteUnit: 1n, blinding: 4242n });
  const poolE = new Contract(D.PoolV2E!, POOL, A);
  const inE = BigInt(await usdc.balanceOf!(D.PoolV2E));
  await send("tier-2 perk claimed privately into a pool E note (tier_claim proof, sent by anyone)", new Contract(D.TierPerks!, PERKS, B).claim!(epoch, 2, hex(w.spent), hex(w.commitment), await prove(v2("tier_claim"), w.inputs)));
  if (BigInt(await usdc.balanceOf!(D.PoolV2E)) - inE !== amount) throw new Error("the perk did not move into pool E");
  if (!(await poolE.spent!(hex(w.spent)))) throw new Error("the perk nullifier is not spent");
  let twice = false;
  try {
    await perks.claim!.staticCall(epoch, 2, hex(w.spent), hex(w.commitment), await prove(v2("tier_claim"), w.inputs));
    twice = true;
  } catch {}
  if (twice) throw new Error("a perk was claimable twice in one epoch");

  // B bonds 100 LUMI as an operator and starts to unbond 70; a slash of 80 waits 48 h, then burns from both
  const bondsB = new Contract(D.OperatorBonds!, BONDS, B);
  const bondsA = new Contract(D.OperatorBonds!, BONDS, A);
  await send("B approves the bonds contract", lumiB.approve!(D.OperatorBonds, 2n ** 255n));
  await send("B bonds 100 LUMI as an operator", bondsB.bond!(100n * E18));
  await send("B asks to unbond 70 (waits 14 days, still slashable)", bondsB.requestUnbond!(70n * E18));
  const dead = BigInt(await lumiA.balanceOf!("0x000000000000000000000000000000000000dEaD"));
  const sid = BigInt(await bondsA.proposeSlash!.staticCall(addrB, 80n * E18, keccak256("0x01")));
  await send("owner proposes slashing B by 80 LUMI, with evidence", bondsA.proposeSlash!(addrB, 80n * E18, keccak256("0x01")));
  let early = false;
  try {
    await bondsA.executeSlash!.staticCall(sid);
    early = true;
  } catch {}
  if (early) throw new Error("a slash executed before its 48-hour challenge");
  await provider.send("evm_increaseTime", [48 * 3600 + 60]);
  await provider.send("evm_mine", []);
  await send("after 48 h the slash executes and burns", bondsA.executeSlash!(sid));
  if (BigInt(await lumiA.balanceOf!("0x000000000000000000000000000000000000dEaD")) - dead !== 80n * E18) throw new Error("80 LUMI were not burned");
  if (BigInt(await bondsA.bondOf!(addrB)) !== 20n * E18) throw new Error("B's bond is not 20 after the slash");
  console.log(`  M10 ok: tiers 2 and 1 from locked stake, root usable only after 6 h, a ${Number(amount) / 1e6} tUSDC perk claimed privately once, 80 LUMI slashed and burned after 48 h`);
}

// ── M7: the lane, pool E → pool H, attested, landing as the exit address's note ───────────────────────────────────────
if (run("m7")) {
  part = "M7";
  console.log("M7: a lane transfer from pool E to pool H");
  const LANE = [
    "function laneContext(uint256,uint256,address,address,uint8,address) view returns (bytes32)",
    "function laneOut(tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 amount, uint256 destChain, address destDesk, address destAsset, address exit),bytes) returns (uint256)",
    "function laneHash(tuple(uint256 srcChain, address srcDesk, address srcAsset, uint256 id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit)) pure returns (bytes32)",
    "function attest(tuple(uint256 srcChain, address srcDesk, address srcAsset, uint256 id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit),bytes[])",
    "function complete(tuple(uint256 srcChain, address srcDesk, address srcAsset, uint256 id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit),bytes32,bytes)",
  ];
  const poolE = new Contract(D.PoolV2E!, POOL, A);
  const deskE = new Contract(D.LaneDeskE!, LANE, A);
  const deskH = new Contract(D.LaneDeskH!, LANE, A);
  const leavesE: bigint[] = [];
  const sizeE = Number(await poolE.treeSize!());
  for (let i = 0; i < sizeE; i++) leavesE.push(BigInt(await poolE.commitments!(i)));
  await advance("pool E: append what is queued", poolE, leavesE);
  await send("approve tUSDC for pool E", usdc.approve!(D.PoolV2E, 2n ** 255n));
  const s = 9501n;
  const me = ownerPub(s);
  const tok = BigInt(D.usdc!);
  const dep = await deposit("pool E: deposit 100 tUSDC (deposit_v2 proof)", D.usdc!, 100n * U, me, 11n, poolE);
  await advance("pool E: append the deposit", poolE, leavesE);
  await send("pre-position 500 tUSDC of inventory at LaneDesk H", usdc.transfer!(D.LaneDeskH, 500n * U));

  // 40 goes out on the lane to B's exit address on pool H; 60 stays shielded on E
  const ctxOf = async (n: bigint) => BigInt(await deskE.laneContext!(n, chainId, D.LaneDeskH, D.usdc, ASSET, addrB));
  const leafE = leavesE.indexOf(dep.note);
  const build = async (n: bigint) =>
    spend({ secret: s, asset: tok, label: dep.label, ins: [{ amount: 100n * U, blinding: 11n, leaf: leafE }], outs: [{ owner: me, amount: 60n * U, blinding: 21n }, { owner: me, amount: 0n, blinding: 22n }], released: 40n * U, to: D.LaneDeskE!, dummy: 555n, tree: leavesE, ctx: await ctxOf(n) });
  let lane = 0n;
  let o = await build(lane);
  const out = (x: typeof o) => ({ root: x.t.root, aspRoot: x.t.aspRoot, nullifiers: x.t.nullifiers, outputs: x.t.outputs, kind: ASSET, asset: D.usdc, amount: 40n * U, destChain: chainId, destDesk: D.LaneDeskH, destAsset: D.usdc, exit: addrB });
  try {
    lane = BigInt(await deskE.laneOut!.staticCall(out(o), o.proof));
  } catch {
    // the proof carries lane id 0: if the desk is past it, prove again for its next id
    for (lane = 1n; lane < 64n; lane++) {
      o = await build(lane);
      try {
        await deskE.laneOut!.staticCall(out(o), o.proof);
        break;
      } catch {}
    }
  }
  const eDesk0 = BigInt(await usdc.balanceOf!(D.LaneDeskE));
  await send(`lane ${lane} out of pool E: 40 tUSDC released to LaneDesk E (transact_v2 proof bound to the lane)`, deskE.laneOut!(out(o), o.proof));
  if (BigInt(await usdc.balanceOf!(D.LaneDeskE)) - eDesk0 !== 40n * U) throw new Error("the released value did not reach LaneDesk E");

  // the attester signs the lane; LaneDesk H lands it as B's note from its inventory
  const l = { srcChain: chainId, srcDesk: D.LaneDeskE, srcAsset: D.usdc, id: lane, destChain: chainId, destDesk: D.LaneDeskH, destAsset: D.usdc, kind: ASSET, amount: 40n * U, exit: addrB };
  const h = await deskH.laneHash!(l);
  const sig = await (A as unknown as { signMessage: (m: Uint8Array) => Promise<string> }).signMessage(Buffer.from(String(h).slice(2), "hex"));
  await send("attester signs the lane; LaneDesk H records it", deskH.attest!(l, [sig]));
  const sB = 9502n;
  const exitLabel = BigInt(await pool.depositLabel!(addrB));
  const landed = noteV2(ASSET, tok, 40n * U, 0n, ownerPub(sB), 33n, exitLabel);
  const inH = BigInt(await usdc.balanceOf!(D.PoolV2H));
  await send("lane lands on pool H as B's 40 tUSDC note (deposit_v2 proof for B's label)", deskH.complete!(l, hex(landed), await prove(v2("deposit_v2"), { owner: ownerPub(sB), blinding: 33n, commitment: landed, kind: ASSET, asset: tok, amount: 40n * U, label: exitLabel })));
  if (BigInt(await usdc.balanceOf!(D.PoolV2H)) - inH !== 40n * U) throw new Error("40 did not land in pool H");
  await advance("pool H: append the landed note");
  if (!leaves.includes(landed)) throw new Error("the landed note is not in pool H's tree");

  // and B can spend it on H: withdraw the 40 to its address
  const bH = BigInt(await usdc.balanceOf!(addrB));
  const w = await spend({ secret: sB, asset: tok, label: exitLabel, ins: [{ amount: 40n * U, blinding: 33n, leaf: leaves.indexOf(landed) }], outs: [{ owner: ownerPub(sB), amount: 0n, blinding: 34n }, { owner: ownerPub(sB), amount: 0n, blinding: 35n }], released: 40n * U, to: addrB, dummy: 36n });
  await send("B withdraws the landed 40 on pool H (transact_v2 proof)", pool.transact!(w.t, w.proof, "0x"));
  if (BigInt(await usdc.balanceOf!(addrB)) - bH !== 40n * U) throw new Error("B did not receive the landed 40");
  console.log("  M7 ok: 40 left pool E on the lane, was attested, landed on pool H as B's note and was withdrawn; 60 stayed shielded on E");
}

// ── M1 (migration): a V1 note withdrawn into the Migrator's escrow and deposited as a V2 note, in one transaction ──────
if (run("migrate")) {
  part = "M1 (V1 → V2)";
  console.log("M1: a V1 → V2 migration");
  const L = JSON.parse(readFileSync(`contracts/deployments/${chainId}-local-v1.json`, "utf8")) as Record<string, string>;
  const V1TX = "tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, address asset, uint256 released, uint256 fee, address to, address relayer)";
  const INTENT = "tuple(address asset, uint256 amount, uint8 kind, bytes32 commitment, address exitTo)";
  const v1 = new Contract(L.AuctionPool!, [
    "function deposit(address,uint256,bytes32,bytes) payable",
    "function depositLabel(address) view returns (uint256)",
    "function advanceTree(uint256,bytes32,bytes)",
    "function root() view returns (bytes32)",
    "function treeSize() view returns (uint256)",
    "function commitments(uint256) view returns (bytes32)",
  ], A);
  const mig = new Contract(L.Migrator!, [`function escrowOf(${INTENT}) view returns (address)`, `function migrate(${V1TX},bytes,bytes,${INTENT},bytes)`], A);
  const { note: noteV1 } = await import("../src/shielded/protocol");
  const tok = BigInt(D.usdc!);
  const s1 = 9601n;
  const o1 = ownerPub(s1);

  // a V1 note, as V1 users hold today: 50 tUSDC deposited and appended (V1's own deposit and tree proofs)
  const leaves1: bigint[] = [];
  for (let i = 0; i < Number(await v1.treeSize!()); i++) leaves1.push(BigInt(await v1.commitments!(i)));
  await send("approve tUSDC for the V1 pool", usdc.approve!(L.AuctionPool, 2n ** 255n));
  const label1 = BigInt(await v1.depositLabel!(addrA));
  const n1 = noteV1(o1, tok, 50n * U, 11n, label1);
  await send("V1: deposit 50 tUSDC (V1 deposit proof)", v1.deposit!(D.usdc, 50n * U, hex(n1), await prove("circuits/target/deposit.json", { owner: o1, blinding: 11n, commitment: n1, asset: tok, amount: 50n * U, label: label1 })));
  await advance("V1: append the deposit", v1, leaves1);

  // the intent: B's exit address gets a 50 tUSDC V2 note (B's secret, labelled for B on PoolV2H)
  const sB = 9602n;
  const label2 = BigInt(await pool.depositLabel!(addrB));
  const n2 = noteV2(ASSET, tok, 50n * U, 0n, ownerPub(sB), 33n, label2);
  const intent = { asset: D.usdc, amount: 50n * U, kind: ASSET, commitment: hex(n2), exitTo: addrB };
  const escrow = (await mig.escrowOf!(intent)) as string;
  // V1's transact: the whole note to the escrow; the V1 context binds the escrow as recipient
  const dummy = noteV1(o1, tok, 0n, 555n, label1);
  const leaf = leaves1.indexOf(n1);
  const nulls = [nullifier(s1, n1, BigInt(leaf)), nullifier(s1, dummy, 0n)];
  const outs = [noteV1(o1, tok, 0n, 21n, label1), noteV1(o1, tok, 0n, 22n, label1)];
  const ctx1 = BigInt(keccak256(abi.encode(["uint256", "address", "address", "address", "uint256"], [chainId, L.AuctionPool, escrow, ZeroAddress, 0n]))) % FIELD;
  const root1 = rootOf(leaves1);
  const v1proof = await prove("circuits/target/transact.json", {
    secret: s1, label: label1, in_amounts: [50n * U, 0n], in_blindings: [11n, 555n], in_indexes: [leaf, 0], in_paths: [pathOf(leaves1, leaf), zeroPath()],
    out_owners: [o1, o1], out_amounts: [0n, 0n], out_blindings: [21n, 22n], asp_index: 0, asp_path: zeroPath(), root: root1, asp_root: 0n,
    spent: nulls, outputs: outs, asset: tok, released: 50n * U, fee: 0n, context: ctx1, public_label: 0n,
  });
  const v2proof = await prove(v2("deposit_v2"), { owner: ownerPub(sB), blinding: 33n, commitment: n2, kind: ASSET, asset: tok, amount: 50n * U, label: label2 });
  const t1 = { root: hex(root1), aspRoot: hex(0n), nullifiers: nulls.map(hex), outputs: outs.map(hex), asset: D.usdc, released: 50n * U, fee: 0n, to: escrow, relayer: ZeroAddress };
  const [v1Before, v2Before] = [BigInt(await usdc.balanceOf!(L.AuctionPool)), BigInt(await usdc.balanceOf!(D.PoolV2H))];
  await send("migrate: V1 withdrawal to the escrow + V2 deposit for B, one transaction (V1 transact + deposit_v2 proofs)", mig.migrate!(t1, v1proof, "0x", intent, v2proof));
  if (v1Before - BigInt(await usdc.balanceOf!(L.AuctionPool)) !== 50n * U) throw new Error("50 did not leave V1");
  if (BigInt(await usdc.balanceOf!(D.PoolV2H)) - v2Before !== 50n * U) throw new Error("50 did not arrive in V2");
  await advance("pool H: append the migrated note");

  // and the migrated note is spendable in V2: B withdraws it
  const bH = BigInt(await usdc.balanceOf!(addrB));
  const w = await spend({ secret: sB, asset: tok, label: label2, ins: [{ amount: 50n * U, blinding: 33n, leaf: leaves.indexOf(n2) }], outs: [{ owner: ownerPub(sB), amount: 0n, blinding: 34n }, { owner: ownerPub(sB), amount: 0n, blinding: 35n }], released: 50n * U, to: addrB, dummy: 36n });
  await send("B withdraws the migrated 50 from V2 (transact_v2 proof)", pool.transact!(w.t, w.proof, "0x"));
  if (BigInt(await usdc.balanceOf!(addrB)) - bH !== 50n * U) throw new Error("B did not receive the migrated 50");
  console.log("  migration ok: 50 left V1 with a real V1 proof, landed in V2 as B's note in the same transaction, and B withdrew it");
}

console.log(`local run: ok (${record.steps.length} transactions in ${LOG})`);
void api.destroy().catch(() => {}); // not awaited: in Node it can wait on idle workers indefinitely
process.exit(0);

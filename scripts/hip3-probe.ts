// bun scripts/hip3-probe.ts <step>: the stock-perps dust test for Tickets on stocks. Can a contract account move USDC
// margin to HyperCore's xyz dex (HIP-3, dex 1, where the stock perps live) and trade a stock perp through CoreWriter?
// The live CoreDesk cannot (it orders a perp by the index the precompiles read it by, and keeps margin on the main dex
// only), so a stock desk is a second CoreDesk; this test decides whether it can work before it is built.
// Runs on HyperEVM mainnet with about $13 through PerpProbe.sol (owner-only, can only pay USDC back to its owner).
//
//   status             read-only: the probe's spot USDC, xyz margin and NVDA position, from the precompiles
//   deploy             deploys the probe, signed by KEY (default V2_TINY_PRIVATE_KEY from the mainnet keys file)
//   fund [usd]         moves USDC (default 13) from KEY's HyperEVM wallet to the probe's HyperCore spot balance (1 USDC
//                      of it activates a new account)
//   margin [usd]       S1: moves `usd` (default 11.5) from spot to the xyz dex (action 13, spot -> dex 1)
//   trade [coin]       S2: IOC buy a little over $10 of xyz:<coin> (default NVDA) at the ask, then IOC sell it back into
//                      the bid (action 1, asset 100,000 + 10,000 · dex + index). Fill, price, fee, delay, cost
//   back               S3: moves the xyz margin back to spot (action 13, dex 1 -> spot)
//   withdraw           the probe's spot USDC back to KEY's HyperEVM wallet
// Every write needs HIP3=1. One step at a time (a lock file). Every step appends to ~/.luminary-v2/hip3-probe.log.
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AbiCoder, Contract, ContractFactory, JsonRpcProvider, Wallet, formatUnits } from "ethers";
import { HYPEREVM } from "../src/shielded/v2/hyperevm";

const DEX = 1; // xyz
const SPOT = 0xffffffff;
const DIR = join(homedir(), ".luminary-v2");
const STATE = join(DIR, "hip3-probe.json");
const LOG = join(DIR, "hip3-probe.log");
const API = "https://api.hyperliquid.xyz/info";
const abi = AbiCoder.defaultAbiCoder();
const rpc = new JsonRpcProvider(HYPEREVM.rpcUrl, 999, { staticNetwork: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const [step = "", arg] = process.argv.slice(2);
const state: { probe?: string } = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => (mkdirSync(DIR, { recursive: true }), writeFileSync(STATE, JSON.stringify(state, null, 2)));
const log = (rec: object) => {
  mkdirSync(DIR, { recursive: true });
  appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), step, arg: arg ?? null, ...rec }) + "\n");
  console.log(JSON.stringify(rec, null, 2));
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Hyperliquid info API's JSON
const info = async (body: object): Promise<any> => {
  const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`info ${JSON.stringify(body)}: ${r.status}`);
  return r.json();
};
const pre = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const read = async (addr: number, types: string[], values: unknown[]) => rpc.call({ to: pre(addr), data: abi.encode(types, values) });

/** The probe's balances as the precompiles report them: spot USDC (8 decimals), xyz account value (6), position (raw). */
const snap = async (who: string, perp: number) => {
  const usdc = BigInt(abi.decode(["uint64", "uint64", "uint64"], await read(0x801, ["address", "uint64"], [who, 0]))[0]);
  const m = await read(0x80f, ["uint32", "address"], [DEX, who]).then(
    (r) => BigInt(abi.decode(["int64", "uint64", "uint64", "int64"], r)[0]),
    () => 0n,
  );
  const szi = await read(0x800, ["address", "uint16"], [who, perp]).then((r) => BigInt(abi.decode(["int64"], r.slice(0, 66))[0]), () => 0n);
  return { usdc, margin: m, szi };
};
const show = (s: Awaited<ReturnType<typeof snap>>, szDec = 3) => ({
  spotUsdc: formatUnits(s.usdc, 8),
  xyzAccountValue: formatUnits(s.margin, 6),
  position: formatUnits(s.szi, szDec),
});
const until = async <T>(get: () => Promise<T>, done: (x: T) => boolean, seconds = 60) => {
  const t0 = Date.now();
  let x = await get();
  while (!done(x) && Date.now() - t0 < seconds * 1000) (await sleep(3000), (x = await get()));
  return { x, landed: done(x), ms: Date.now() - t0 };
};
/** HyperCore's perp price grid: at most 5 significant figures and 6 − szDecimals decimals. */
const grid = (px: number, szDec: number) => Number(Number(px.toPrecision(5)).toFixed(6 - szDec));

const lock = () => {
  const file = join(DIR, "hip3-probe.lock");
  if (existsSync(file)) {
    const [pid, other] = readFileSync(file, "utf8").split(" ");
    let alive = true;
    try {
      process.kill(Number(pid), 0);
    } catch {
      alive = false;
    }
    if (alive) throw new Error(`\`${other}\` is still running (pid ${pid}): wait for it to finish, then run \`${step}\``);
  }
  mkdirSync(DIR, { recursive: true });
  writeFileSync(file, `${process.pid} ${step}`);
  process.on("exit", () => existsSync(file) && readFileSync(file, "utf8").startsWith(`${process.pid} `) && unlinkSync(file));
  process.on("SIGINT", () => process.exit(130));
};
const signer = () => {
  if (process.env["HIP3"] !== "1") throw new Error("writes need HIP3=1 (the owner's go-ahead)");
  lock();
  const name = `${process.env["KEY"] ?? "V2_TINY_PRIVATE_KEY"}=`;
  const key = readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith(name))
    ?.slice(name.length)
    .trim();
  if (!key) throw new Error(`${name.slice(0, -1)} is not in the keys file`);
  return new Wallet(key, rpc);
};
const artifact = () =>
  JSON.parse(readFileSync(new URL("../contracts/out/PerpProbe.sol/PerpProbe.json", import.meta.url), "utf8")) as {
    abi: object[];
    bytecode: { object: string };
  };
const probe = (w?: Wallet) => {
  if (!state.probe) throw new Error("no probe yet: run `deploy` first");
  return new Contract(state.probe, artifact().abi as never, w ?? rpc);
};
const send = async (p: Promise<{ wait: (n: number, t: number) => Promise<{ hash: string; status: number | null } | null> }>) => {
  const r = await (await p).wait(1, 300_000);
  if (!r || r.status !== 1) throw new Error("transaction failed");
  return r.hash;
};
/** xyz:<coin>'s precompile index (10,000 · dex + its place in the dex's universe) and size decimals. */
const market = async (coin: string) => {
  const meta = await info({ type: "meta", dex: "xyz" });
  const i = meta.universe.findIndex((u: { name: string }) => u.name === `xyz:${coin}`);
  if (i < 0) throw new Error(`xyz:${coin} is not listed`);
  return { perp: DEX * 10_000 + i, szDec: meta.universe[i].szDecimals as number, isolatedOnly: !!meta.universe[i].onlyIsolated };
};

switch (step) {
  case "status": {
    const who = probe().target as string;
    const m = await market(arg ?? "NVDA");
    log({ probe: who, ...show(await snap(who, m.perp), m.szDec) });
    break;
  }
  case "deploy": {
    const w = signer();
    if (state.probe) throw new Error(`a probe already exists at ${state.probe}`);
    const a = artifact();
    const c = await new ContractFactory(a.abi as never, a.bytecode.object, w).deploy(HYPEREVM.usdc, { gasLimit: 1_500_000n });
    await c.waitForDeployment();
    state.probe = await c.getAddress();
    save();
    log({ probe: state.probe, tx: c.deploymentTransaction()?.hash });
    break;
  }
  case "fund": {
    const w = signer();
    const p = probe(w);
    const who = p.target as string;
    const amount = BigInt(Math.round(Number(arg ?? 13) * 1e6));
    const token = new Contract(
      HYPEREVM.usdc,
      ["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)"],
      w,
    );
    const have = (await token.getFunction("balanceOf")(w.address)) as bigint;
    if (have < amount) throw new Error(`the wallet holds ${formatUnits(have, 6)} USDC on HyperEVM, needs ${formatUnits(amount, 6)}`);
    const before = await snap(who, 10_002);
    const approved = (await token.getFunction("allowance")(w.address, who)) as bigint;
    const approve = approved >= amount ? "already approved" : await send(token.getFunction("approve")(who, amount, { gasLimit: 100_000n }));
    const tx = await send(p.getFunction("toCore")(amount, { gasLimit: 400_000n }));
    const r = await until(() => snap(who, 10_002), (s) => s.usdc > before.usdc, 90);
    log({ approve, tx, sent: formatUnits(amount, 6), landed: r.landed, ms: r.ms, credited: formatUnits(r.x.usdc - before.usdc, 8) });
    break;
  }
  case "margin": {
    const w = signer();
    const p = probe(w);
    const who = p.target as string;
    const wei = BigInt(Math.round(Number(arg ?? 11.5) * 1e8));
    const before = await snap(who, 10_002);
    if (before.usdc < wei) throw new Error(`the probe holds ${formatUnits(before.usdc, 8)} USDC on spot: fund it first`);
    const tx = await send(p.getFunction("move")(SPOT, DEX, wei, { gasLimit: 200_000n }));
    const r = await until(() => snap(who, 10_002), (s) => s.margin > before.margin);
    log({
      result: r.landed ? "PASS: margin reached the xyz dex (S1)" : "FAIL: no margin reached the xyz dex (S1)",
      tx,
      ms: r.ms,
      before: show(before),
      after: show(r.x),
    });
    break;
  }
  case "trade": {
    const w = signer();
    const p = probe(w);
    const who = p.target as string;
    const coin = arg ?? "NVDA";
    const m = await market(coin);
    const book = await info({ type: "l2Book", coin: `xyz:${coin}` });
    const [bid, ask] = [Number(book.levels[0]?.[0]?.px), Number(book.levels[1]?.[0]?.px)];
    if (!bid || !ask) throw new Error(`xyz:${coin} needs a bid and an ask`);
    const lot = 10 ** -m.szDec;
    const size = Math.ceil(10.6 / bid / lot) * lot; // both legs over HyperCore's $10 minimum
    const sz = BigInt(Math.round(size * 1e8));
    const before = await snap(who, m.perp);
    if (before.szi !== 0n) throw new Error("the probe already holds a position: run `trade` only from flat");
    if (Number(before.margin) / 1e6 < (size * ask) / 2) throw new Error(`xyz margin ${formatUnits(before.margin, 6)} is too thin: run \`margin\` first`);
    const buyLimit = grid(ask * 1.01, m.szDec);
    const buyTx = await send(p.getFunction("order")(m.perp, true, BigInt(Math.round(buyLimit * 1e8)), sz, { gasLimit: 200_000n }));
    const b = await until(() => snap(who, m.perp), (s) => s.szi !== before.szi);
    let sell: object | null = null;
    if (b.landed) {
      const bid2 = Number((await info({ type: "l2Book", coin: `xyz:${coin}` })).levels[0]?.[0]?.px);
      const sellLimit = grid(bid2 * 0.99, m.szDec);
      const held = b.x.szi; // raw, 10^-szDec
      const sellTx = await send(p.getFunction("order")(m.perp, false, BigInt(Math.round(sellLimit * 1e8)), held * 10n ** BigInt(8 - m.szDec), { gasLimit: 200_000n }));
      const s = await until(() => snap(who, m.perp), (x) => x.szi === 0n);
      sell = { bid: bid2, limit: sellLimit, tx: sellTx, closed: s.landed, ms: s.ms, after: show(s.x, m.szDec) };
    }
    const after = await snap(who, m.perp);
    const fills = ((await info({ type: "userFills", user: who })) as { coin: string }[]).filter((f) => f.coin === `xyz:${coin}`).slice(0, 4);
    const closed = (sell as { closed?: boolean } | null)?.closed;
    log({
      result: b.landed && closed ? "PASS: IOC buy and IOC sell both filled on xyz (S2)" : b.landed ? "HALF: the buy filled, the sell did not (S2)" : "FAIL: the IOC buy did not fill (S2)",
      coin: `xyz:${coin}`,
      perp: m.perp,
      orderAsset: 100_000 + m.perp,
      size,
      buy: { ask, limit: buyLimit, tx: buyTx, ms: b.ms, position: formatUnits(b.x.szi, m.szDec) },
      sell,
      costUsd: formatUnits(before.margin - after.margin, 6),
      fills,
    });
    break;
  }
  case "back": {
    const w = signer();
    const p = probe(w);
    const who = p.target as string;
    const st = await info({ type: "clearinghouseState", user: who, dex: "xyz" });
    const free = BigInt(Math.floor(Number(st.withdrawable) * 1e6)) * 100n; // 6 -> 8 decimals
    if (free === 0n) throw new Error("no withdrawable margin on the xyz dex");
    const before = await snap(who, 10_002);
    const tx = await send(p.getFunction("move")(DEX, SPOT, free, { gasLimit: 200_000n }));
    const r = await until(() => snap(who, 10_002), (s) => s.usdc > before.usdc);
    log({
      result: r.landed ? "PASS: margin came back from the xyz dex (S3)" : "FAIL: the margin did not come back (S3)",
      tx,
      moved: formatUnits(free, 8),
      before: show(before),
      after: show(r.x),
    });
    break;
  }
  case "withdraw": {
    const w = signer();
    const p = probe(w);
    const who = p.target as string;
    const s = await snap(who, 10_002);
    const keep = 1_000_000n; // 0.01 USDC for HyperCore's fee on the EVM credit
    if (s.usdc > keep) {
      const tx = await send(p.getFunction("toEvm")(s.usdc - keep, { gasLimit: 200_000n }));
      const r = await until(() => snap(who, 10_002), (x) => x.usdc < s.usdc);
      log({ tx, landed: r.landed, moved: formatUnits(s.usdc - keep, 8) });
      await sleep(5000);
    }
    log({ sweep: await send(p.getFunction("sweep")({ gasLimit: 100_000n })), to: "the signing wallet" });
    break;
  }
  default:
    throw new Error("usage: bun scripts/hip3-probe.ts status | deploy | fund [usd] | margin [usd] | trade [coin] | back | withdraw");
}

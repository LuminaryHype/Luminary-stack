// bun scripts/hip4-probe.ts <step> [outcome]: the HIP-4 dust test (Private Outcomes backend spec, T1 T6 T7 T8). Can a
// contract account split, sell, merge and settle HIP-4 outcome shares through CoreWriter? If any of the four fails, the
// Private Outcomes design is dead; if they pass, OutcomeDesk can be built on measured numbers instead of guesses.
// Runs on HyperEVM mainnet with about $5 through OutcomeProbe.sol (owner-only, can only pay USDC back to its owner).
//
//   markets            read-only: HIP-4 price markets with their settle time and YES book; pick one settling in 2-12 h
//   status <outcome>   read-only: the probe's USDC and the outcome's YES/NO shares, from the precompiles and the API
//   deploy             deploys the probe, signed by KEY (default V2_TINY_PRIVATE_KEY from the mainnet keys file)
//   fund [usd]         moves USDC (default 5) from KEY's HyperEVM wallet to the probe's HyperCore account (1 USDC of it
//                      activates the account)
//   t1 <outcome>       split three sets (action 17): which `wei` unit lands, shares per set, USDC per set, delay
//   t6 <outcome> [side] [shares]  IOC buy `shares` (default 12) of `side` (0 YES, 1 NO) at the ask, then IOC sell them
//                      back into the bid (action 1, asset 100,000,000 + encoding). Both legs must be $10 or more:
//                      HyperCore drops smaller orders. Fill, price, fee, delay, round-trip cost
//   t7 <outcome>       merge one set back (action 17): USDC returned, fee
//   t8 <outcome>       holds 2 YES + 2 NO through HyperCore's settlement and records what the contract account is paid
//   withdraw           the probe's HyperCore USDC back to KEY's HyperEVM wallet
// Every write needs HIP4=1. Every step appends its measurements to ~/.luminary-v2/hip4-probe.log (one JSON line each)
// and the probe's address is kept in ~/.luminary-v2/hip4-probe.json. Nothing secret is printed.
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AbiCoder, Contract, ContractFactory, JsonRpcProvider, Wallet, formatUnits } from "ethers";
import { HYPEREVM } from "../src/shielded/v2/hyperevm";

const OFFSET = 100_000_000; // outcome side token / order asset = 100,000,000 + 10 · outcome + side
const SHARE = 100_000n; // spot-balance wei per share (read on 999 from accounts holding outcome shares)
const USDC_WEI = 100_000_000n; // HyperCore USDC wei per dollar
const SETS = 3n;
const DIR = join(homedir(), ".luminary-v2");
const STATE = join(DIR, "hip4-probe.json");
const LOG = join(DIR, "hip4-probe.log");
const API = "https://api.hyperliquid.xyz/info";
const abi = AbiCoder.defaultAbiCoder();
const rpc = new JsonRpcProvider(HYPEREVM.rpcUrl, 999, { staticNetwork: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const [step = "", arg] = process.argv.slice(2);
const outcome = Number(arg);
const needOutcome = () => {
  if (!Number.isInteger(outcome) || outcome <= 0) throw new Error(`usage: bun scripts/hip4-probe.ts ${step} <outcome id>`);
};
const state: { probe?: string; weiPerSet?: string } = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => (mkdirSync(DIR, { recursive: true }), writeFileSync(STATE, JSON.stringify(state, null, 2)));
const log = (rec: object) => {
  mkdirSync(DIR, { recursive: true });
  appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), step, outcome: arg ?? null, ...rec }) + "\n");
  console.log(JSON.stringify(rec, null, 2));
};

const info = async (body: object) => {
  const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`info ${JSON.stringify(body)}: ${r.status}`);
  return r.json();
};
const precompile = async (addr: string, data: string) => rpc.call({ to: addr, data });
/** Raw spot balance from the 0x801 precompile: token 0 = USDC (8 decimals), 100,000,000 + encoding = shares (10^5). */
const balance = async (who: string, token: number) => {
  try {
    const ret = await precompile("0x0000000000000000000000000000000000000801", abi.encode(["address", "uint64"], [who, token]));
    return BigInt(abi.decode(["uint64", "uint64", "uint64"], ret)[0]);
  } catch {
    return 0n; // no such balance yet
  }
};
type Snap = { usdc: bigint; yes: bigint; no: bigint };
const snap = async (who: string): Promise<Snap> => {
  const [usdc, yes, no] = await Promise.all([balance(who, 0), balance(who, OFFSET + outcome * 10), balance(who, OFFSET + outcome * 10 + 1)]);
  return { usdc, yes, no };
};
const show = (s: Snap) => ({ usdc: formatUnits(s.usdc, 8), yes: formatUnits(s.yes, 5), no: formatUnits(s.no, 5) });
const delta = (a: Snap, b: Snap) => ({ usdc: formatUnits(b.usdc - a.usdc, 8), yes: formatUnits(b.yes - a.yes, 5), no: formatUnits(b.no - a.no, 5) });
/** Polls until `moved` holds or `seconds` pass; returns the last snapshot and how long it took. */
const settle = async (who: string, before: Snap, moved: (s: Snap) => boolean, seconds = 90) => {
  const t0 = Date.now();
  let s = before;
  while (Date.now() - t0 < seconds * 1000) {
    await sleep(3000);
    s = await snap(who);
    if (moved(s)) return { s, ms: Date.now() - t0, landed: true };
  }
  return { s, ms: Date.now() - t0, landed: false };
};
const pxOf = async (encoding: number) => {
  try {
    const ret = await precompile("0x0000000000000000000000000000000000000808", abi.encode(["uint32"], [OFFSET + encoding]));
    return Number(BigInt(abi.decode(["uint64"], ret)[0])) / 1e8;
  } catch {
    return null;
  }
};
/** HyperCore's price grid for outcome sides: at most 5 significant figures, within 0.001 and 0.999. */
const grid = (px: number) => Math.min(0.999, Math.max(0.001, Number(px.toPrecision(5))));

/** One write step at a time: two at once share the wallet's nonce and the probe's balance (withdraw emptied it under t1). */
const lock = () => {
  const file = join(DIR, "hip4-probe.lock");
  if (existsSync(file)) {
    const [pid, other] = readFileSync(file, "utf8").split(" ");
    let alive = true;
    try {
      process.kill(Number(pid), 0);
    } catch {
      alive = false; // left by a step that was killed
    }
    if (alive) throw new Error(`\`${other}\` is still running (pid ${pid}): wait for it to finish, then run \`${step}\``);
  }
  mkdirSync(DIR, { recursive: true });
  writeFileSync(file, `${process.pid} ${step}`);
  const free = () => existsSync(file) && readFileSync(file, "utf8").startsWith(`${process.pid} `) && unlinkSync(file);
  process.on("exit", free);
  process.on("SIGINT", () => process.exit(130));
};
const signer = () => {
  if (process.env["HIP4"] !== "1") throw new Error("writes need HIP4=1 (the owner's go-ahead)");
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
  JSON.parse(readFileSync(new URL("../contracts/out/OutcomeProbe.sol/OutcomeProbe.json", import.meta.url), "utf8")) as {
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

switch (step) {
  case "markets": {
    const om = (await info({ type: "outcomeMeta" })) as { outcomes: { outcome: number; name: string; description: string; quoteToken: string; venue?: string }[] };
    const now = Date.now();
    const rows = om.outcomes
      .filter((o) => /binaryPrice|priceTouch/.test(o.name))
      .map((o) => {
        const t = /time:(\d{8})-(\d{4})/.exec(o.description);
        const at = t ? Date.UTC(+t[1]!.slice(0, 4), +t[1]!.slice(4, 6) - 1, +t[1]!.slice(6), +t[2]!.slice(0, 2), +t[2]!.slice(2)) : NaN;
        return { ...o, hours: (at - now) / 3_600_000 };
      })
      .filter((o) => o.hours >= 2 && o.hours <= 24) // settles after the test steps, within a day
      .sort((a, b) => a.hours - b.hours)
      .slice(0, 25);
    for (const o of rows) {
      const book = (await info({ type: "l2Book", coin: `#${o.outcome * 10}` })) as { levels: { px: string; sz: string }[][] };
      const [bid, ask] = [book.levels[0]?.[0], book.levels[1]?.[0]];
      console.log(
        `${String(o.outcome).padEnd(6)} in ${o.hours.toFixed(1).padStart(6)} h  ${o.quoteToken}  YES bid ${bid ? `${bid.px} x ${bid.sz}` : "-"}  ask ${ask ? `${ask.px} x ${ask.sz}` : "-"}  ${o.venue ?? ""}  ${o.description.slice(0, 90)}`,
      );
    }
    console.log("\nPick one settling in 2-12 hours with a YES bid (t6 sells into it), quoted in USDC.");
    break;
  }
  case "status": {
    needOutcome();
    const p = probe().target as string;
    const [s, api, yesPx, noPx] = await Promise.all([
      snap(p),
      info({ type: "spotClearinghouseState", user: p }),
      pxOf(outcome * 10),
      pxOf(outcome * 10 + 1),
    ]);
    log({ probe: p, precompile: show(s), api: (api as { balances: unknown[] }).balances, yesPx, noPx });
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
    const amount = BigInt(Math.round(Number(arg ?? 5) * 1e6));
    const token = new Contract(
      HYPEREVM.usdc,
      ["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)"],
      w,
    );
    const have = (await token.getFunction("balanceOf")(w.address)) as bigint;
    if (have < amount) throw new Error(`the wallet holds ${formatUnits(have, 6)} USDC on HyperEVM, needs ${formatUnits(amount, 6)}`);
    const before = await snap(p.target as string);
    // a re-run after an interrupted fund skips the approval it already made
    const approved = (await token.getFunction("allowance")(w.address, p.target)) as bigint;
    const approve = approved >= amount ? "already approved" : await send(token.getFunction("approve")(p.target, amount, { gasLimit: 100_000n }));
    const tx = await send(p.getFunction("toCore")(amount, { gasLimit: 400_000n }));
    const r = await settle(p.target as string, before, (s) => s.usdc > before.usdc);
    const exists = await precompile("0x0000000000000000000000000000000000000810", abi.encode(["address"], [p.target])).then(
      (x) => abi.decode(["bool"], x)[0] as boolean,
      () => false,
    );
    log({ approve, tx, sent: formatUnits(amount, 6), landed: r.landed, ms: r.ms, credited: formatUnits(r.s.usdc - before.usdc, 8), accountExists: exists });
    break;
  }
  case "t1": {
    needOutcome();
    const w = signer();
    const p = probe(w);
    const who = p.target as string;
    const start = await snap(who);
    // The docs give action 17's amount as `wei`, a multiple of the outcome's size step, without saying of which token.
    // Try share wei first (3 sets = 3 · 10^5), then USDC wei (3 · 10^8); a wrong unit is dropped or too small to matter,
    // and the probe never holds enough for the other reading to spend more than it has.
    const tries: object[] = [];
    let got: Awaited<ReturnType<typeof settle>> | null = null;
    let sent = 0n;
    for (const w_ of [SETS * SHARE, SETS * USDC_WEI]) {
      const before = await snap(who);
      const tx = await send(p.getFunction("outcomeOp")(0, outcome, w_, { gasLimit: 200_000n }));
      const r = await settle(who, before, (s) => s.yes > before.yes || s.no > before.no);
      tries.push({ wei: w_.toString(), tx, landed: r.landed, ms: r.ms, delta: delta(before, r.s) });
      if (r.landed) {
        got = r;
        sent = w_;
        break;
      }
    }
    if (!got) {
      log({ result: "FAIL: no split landed (T1). A contract account cannot split, or the payload is wrong.", tries });
      break;
    }
    const d = got.s.yes - start.yes; // share wei the accepted amount made
    const weiPerSet = (sent * SHARE) / d; // action 17 wei per whole set
    if (got.s.yes < SETS * SHARE) {
      // a tiny unit landed: top up to three whole sets with the measured rate
      const before = got.s;
      const more = ((SETS * SHARE - got.s.yes) * weiPerSet) / SHARE;
      const tx = await send(p.getFunction("outcomeOp")(0, outcome, more, { gasLimit: 200_000n }));
      const r = await settle(who, before, (s) => s.yes > before.yes);
      tries.push({ topUp: more.toString(), tx, landed: r.landed, delta: delta(before, r.s) });
      got = r;
    }
    state.weiPerSet = weiPerSet.toString();
    save();
    log({
      result: "PASS: split landed (T1)",
      weiPerSet: weiPerSet.toString(),
      usdcPerSet: formatUnits(((start.usdc - got.s.usdc) * SHARE) / (got.s.yes - start.yes), 8),
      tries,
      before: show(start),
      after: show(got.s),
    });
    break;
  }
  case "t6": {
    needOutcome();
    const w = signer();
    const p = probe(w);
    const who = p.target as string;
    // HyperCore drops orders under $10 of value (a 1-share sell at 0.034 vanished without a trace, 6 Dec), so T6 is a
    // round trip big enough for both legs: IOC buy `shares` of `side` at the ask, then IOC sell them back into the bid.
    const side = Number(process.argv[4] ?? 0);
    const shares = BigInt(process.argv[5] ?? 12);
    const enc = outcome * 10 + side;
    const bal = () => balance(who, OFFSET + enc);
    const book = (await info({ type: "l2Book", coin: `#${enc}` })) as { levels: { px: string; sz: string }[][] };
    const bid = Number(book.levels[0]?.[0]?.px);
    const ask = Number(book.levels[1]?.[0]?.px);
    const n = Number(shares);
    if (!bid || !ask) throw new Error(`#${enc} needs both a bid and an ask`);
    if (bid * n < 10.5 || ask * n < 10.5) throw new Error(`${n} shares at bid ${bid} / ask ${ask} is under the $10 minimum on one leg: use more shares`);
    if (Number(book.levels[1]![0]!.sz) < n) throw new Error(`only ${book.levels[1]![0]!.sz} shares at the ask`);
    const usdc0 = await balance(who, 0);
    if (Number(usdc0) / 1e8 < ask * n * 1.02) throw new Error(`the probe holds ${formatUnits(usdc0, 8)} USDC on HyperCore, the buy needs about ${(ask * n * 1.02).toFixed(2)}: fund it first`);
    const held0 = await bal();
    const buyLimit = grid(ask * 1.01);
    const buyTx = await send(p.getFunction("order")(enc, true, BigInt(Math.round(buyLimit * 1e8)), shares * 100_000_000n, { gasLimit: 200_000n }));
    const t0 = Date.now();
    let held1 = held0;
    while (held1 === held0 && Date.now() - t0 < 60_000) (await sleep(3000), (held1 = await bal()));
    const bought = held1 - held0;
    let sell: object | null = null;
    if (bought > 0n) {
      const b2 = Number(((await info({ type: "l2Book", coin: `#${enc}` })) as { levels: { px: string }[][] }).levels[0]?.[0]?.px);
      const sellLimit = grid(b2 * 0.98);
      const sellTx = await send(p.getFunction("order")(enc, false, BigInt(Math.round(sellLimit * 1e8)), bought * 1000n, { gasLimit: 200_000n }));
      const t1 = Date.now();
      let held2 = held1;
      while (held2 === held1 && Date.now() - t1 < 60_000) (await sleep(3000), (held2 = await bal()));
      sell = { bid: b2, limit: sellLimit, tx: sellTx, sold: formatUnits(held1 - held2, 5), ms: Date.now() - t1 };
    }
    const usdc1 = await balance(who, 0);
    const fills = ((await info({ type: "userFills", user: who })) as { coin: string }[]).filter((f) => f.coin === `#${enc}`).slice(0, 4);
    const sold = sell && (sell as { sold: string }).sold !== "0.0";
    log({
      result: bought > 0n && sold ? "PASS: IOC buy and IOC sell both filled (T6)" : bought > 0n ? "HALF: the buy filled, the sell did not (T6)" : "FAIL: the IOC buy did not fill (T6)",
      encoding: enc,
      buy: { ask, limit: buyLimit, tx: buyTx, bought: formatUnits(bought, 5) },
      sell,
      costUsd: formatUnits(usdc0 - usdc1, 8),
      fills,
    });
    break;
  }
  case "t7": {
    needOutcome();
    const w = signer();
    const p = probe(w);
    const who = p.target as string;
    if (!state.weiPerSet) throw new Error("run t1 first (it measures the wei per set)");
    const before = await snap(who);
    if (before.yes < SHARE || before.no < SHARE) throw new Error("the probe holds no complete set");
    const tx = await send(p.getFunction("outcomeOp")(1, outcome, BigInt(state.weiPerSet), { gasLimit: 200_000n }));
    const r = await settle(who, before, (s) => s.yes < before.yes && s.no < before.no);
    log({
      result: r.landed ? "PASS: merge landed (T7)" : "FAIL: no merge landed (T7)",
      tx,
      ms: r.ms,
      delta: delta(before, r.s),
      feeUsd: r.landed ? formatUnits(USDC_WEI - (r.s.usdc - before.usdc), 8) : null,
    });
    break;
  }
  case "t8": {
    needOutcome();
    const who = probe().target as string;
    lock(); // withdraw must wait for settlement
    const before = await snap(who);
    if (before.yes === 0n && before.no === 0n) throw new Error("the probe holds no shares of this outcome");
    console.log(`holding ${JSON.stringify(show(before))}; waiting for HyperCore to settle (checks every minute, Ctrl-C is safe)`);
    const t0 = Date.now();
    let s = before;
    // settled = the shares are gone AND USDC came in: a read that comes back all zero (USDC too) is a failed read, not a
    // payout (on 7 Dec one passed T8 five hours before the market settled)
    while (s.yes !== 0n || s.no !== 0n || s.usdc <= before.usdc) {
      await sleep(60_000);
      s = await snap(who);
    }
    const ledger = await info({ type: "userNonFundingLedgerUpdates", user: who, startTime: t0 - 3_600_000 });
    // a YES share pays settleFraction, a NO share 1 - settleFraction: two unknowns from one payout need the ledger
    log({
      result: "PASS: the contract account was paid out at settlement (T8)",
      waitedMin: Math.round((Date.now() - t0) / 60_000),
      before: show(before),
      after: show(s),
      paid: formatUnits(s.usdc - before.usdc, 8),
      ledger,
    });
    break;
  }
  case "withdraw": {
    const w = signer();
    const p = probe(w);
    const who = p.target as string;
    const core = await balance(who, 0);
    const keep = 1_000_000n; // 0.01 USDC for HyperCore's fee on the EVM credit (about 0.0013)
    if (core > keep) {
      const before = await snap(who);
      const tx = await send(p.getFunction("toEvm")(core - keep, { gasLimit: 200_000n }));
      const r = await settle(who, before, (s) => s.usdc < before.usdc);
      log({ tx, landed: r.landed, moved: formatUnits(core - keep, 8) });
      await sleep(5000);
    }
    const tx = await send(p.getFunction("sweep")({ gasLimit: 100_000n }));
    log({ sweep: tx, to: "the signing wallet" });
    break;
  }
  default:
    throw new Error("usage: bun scripts/hip4-probe.ts markets | status <outcome> | deploy | fund [usd] | t1|t6|t7|t8 <outcome> | withdraw");
}
process.exit(0);

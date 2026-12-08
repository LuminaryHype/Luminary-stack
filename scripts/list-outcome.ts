// bun scripts/list-outcome.ts <outcome> [market id] [send]: lists a HIP-4 outcome on HyperEVM mainnet's OutcomeDesk for
// V2 Private Outcomes. Reads the outcome from Hyperliquid (outcomeMeta: quoted in USDC, not settled, its settle time
// which it must give: one time field, YYYYMMDD-HHMM) and lists it as an Outcome market in the MarketRegistry (priced off HyperCore, calls every
// 15 minutes, at least two orders: the desk's quotes make a lone order fill), then on the desk: the outcome, 100,000
// action-17 wei a share, HyperCore's 0.14% settle fee, and its YES / NO spot tokens (100,000,000 + 10 · outcome + side).
// The market's asset is the YES token's system address (an identifier: no EVM token is held). The market id defaults to
// the next free one from 401. Without `send` it prints the plan and sends nothing; with `send` it also needs
// OUTCOMES_LIST=1 (the owner's go-ahead). Signed by the V2 deployer (V2_TINY_PRIVATE_KEY in the mainnet keys file): the
// owner of the registry and the desk until the hand-off, then the lister of OutcomeAdmin (HYPEREVM.OutcomeAdmin), which
// assigns the id and fixes the same settings on chain. Nothing secret is printed. `bun scripts/hip4-probe.ts markets` lists candidates.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Contract, NonceManager, Wallet, ZeroAddress, getAddress } from "ethers";
import { HYPEREVM, rpcFor } from "../src/shielded/v2/hyperevm";
import { settleTimeOf } from "../src/shielded/v2/outcomeKeeper";

const args = process.argv.slice(2);
const send = args.includes("send");
const [outcome, idArg] = args.filter((a) => a !== "send").map(Number);
if (!outcome) throw new Error("usage: bun scripts/list-outcome.ts <outcome> [market id] [send]");
const CALL_INTERVAL = 900;
const SHARE_WEI = 100_000n;
const SETTLE_FEE_BPS = 14;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Hyperliquid info API's JSON
const info = async (body: object): Promise<any> =>
  (await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
const o = ((await info({ type: "outcomeMeta" })).outcomes as { outcome: number; name: string; description: string; quoteToken: string }[]).find(
  (x) => x.outcome === outcome,
);
if (!o) throw new Error(`outcome ${outcome} is not open on HyperCore (settled, or no such outcome)`);
if (o.quoteToken !== "USDC") throw new Error(`outcome ${outcome} is quoted in ${o.quoteToken}: the desk takes USDC only`);
// the keeper stops a market's calls 15 minutes before its settle time, so an outcome without one it can read is refused
const settles = settleTimeOf(o.description);
if (settles === null) throw new Error(`outcome ${outcome} has no settle time the keeper can read (one time:YYYYMMDD-HHMM field): not listed`);
const settlesAt = settles * 1000;
if (settlesAt - Date.now() < 2 * 3_600_000) throw new Error("it settles within 2 hours: pick a later one");
const book = await info({ type: "l2Book", coin: `#${outcome * 10}` });
const [bid, ask] = [book.levels?.[0]?.[0]?.px, book.levels?.[1]?.[0]?.px];

const rpc = rpcFor(HYPEREVM.rpcUrl, 999); // paced: waits out the public RPC's rate limits
const M =
  "tuple(uint8 kind,uint8 refSource,address asset,address quote,address feed,uint32 coreIndex,uint88 unit,uint16 bandBps,uint32 maxAge,uint32 callInterval,uint16 maxLeverageX10,uint128 orderCap,uint128 callCap,uint128 netCap,uint8 minParticipants,bool listed)";
const registry = new Contract(HYPEREVM.MarketRegistry, [`function setMarket(uint32,${M})`, "function marketIds() view returns (uint32[])"], rpc);
const ids = ((await registry.getFunction("marketIds")()) as bigint[]).map(Number);
const id = idArg || Math.max(400, ...ids.filter((x) => x > 400 && x < 500)) + 1;
if (ids.includes(id) && !idArg) throw new Error(`market ${id} exists`);
const [yes, no] = [100_000_000n + 10n * BigInt(outcome), 100_000_001n + 10n * BigInt(outcome)];
const asset = getAddress("0x20" + yes.toString(16).padStart(38, "0"));
const market = [4, 1, asset, HYPEREVM.usdc, ZeroAddress, 0, 1, 100, 60, CALL_INTERVAL, 0, 0, 0, 0, 2, true];
console.log(
  `outcome ${outcome} as market ${id}: ${o.description}\n  settles ${new Date(settlesAt).toISOString()}; YES book ${bid ?? "-"} / ${ask ?? "-"}; tokens ${yes} / ${no}; calls every ${CALL_INTERVAL / 60} min`,
);
if (!bid || !ask) console.log("  the YES book is one-sided now: the desk does not quote until it has both sides");

if (!send) process.exit(0);
if (!HYPEREVM.OutcomeDesk) throw new Error("HYPEREVM.OutcomeDesk is empty: deploy the desk first (DeployV2Outcomes.s.sol)");
if (process.env["OUTCOMES_LIST"] !== "1") throw new Error("listing an outcome opens it: set OUTCOMES_LIST=1 once the owner has approved it");
const name = "V2_TINY_PRIVATE_KEY=";
const key = readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8")
  .split(/\r?\n/)
  .find((x) => x.startsWith(name))
  ?.slice(name.length)
  .trim();
if (!key) throw new Error("no deployer key");
const w = new NonceManager(new Wallet(key, rpc));
const desk = new Contract(
  HYPEREVM.OutcomeDesk,
  ["function setOutcome(uint32,uint32,uint64,uint16)", "function setCoreTokens(uint32,uint64,uint64)", "function outcomes(uint32) view returns (tuple(uint32 outcome, uint64 shareWei, uint16 settleFeeBps, uint64[2] coreToken, bool set))"],
  w,
);
const gas = { gasLimit: 1_000_000n };
if (HYPEREVM.OutcomeAdmin) {
  if (idArg) throw new Error("OutcomeAdmin assigns the market id: leave it out");
  const admin = new Contract(HYPEREVM.OutcomeAdmin, ["function list(uint32) returns (uint32)"], w);
  await (await admin.getFunction("list")(outcome, gas)).wait(1, 300_000);
  console.log(`listed outcome ${outcome} through OutcomeAdmin as market ${id}: the keeper schedules its calls from its next pass`);
  process.exit(0);
}
await (await registry.connect(w).getFunction("setMarket")(id, market, gas)).wait(1, 300_000);
if (!(await desk.getFunction("outcomes")(id)).set) await (await desk.getFunction("setOutcome")(id, outcome, SHARE_WEI, SETTLE_FEE_BPS, gas)).wait(1, 300_000);
await (await desk.getFunction("setCoreTokens")(id, yes, no, gas)).wait(1, 300_000);
console.log(`listed outcome ${outcome} as market ${id}: the keeper schedules its calls from its next pass`);

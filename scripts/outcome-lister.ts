// bun scripts/outcome-lister.ts [send]: lists next week's BTC question on V2 Private Outcomes when it is due
// (src/shielded/v2/outcomeLister.ts): one weekly "BTC above $X" question is kept open, the next listed about two days
// before the last one settles, at the strike nearest BTC's price. Run once a day by a scheduled task on the keeper PC
// (~/.luminary-v2/run-outcome-lister.ps1); it reads HyperCore and the chain, and when a listing is due runs
// scripts/list-outcome.ts for it. Without `send` it prints what it would list; with `send` it lists, and list-outcome.ts
// then also needs OUTCOMES_LIST=1 (the owner's go-ahead, which the scheduled task sets). Signed there by the V2
// deployer (owner of the registry and the desk): this process holds no key and exits after one run.
import { execFileSync } from "node:child_process";
import { Contract } from "ethers";
import { HYPEREVM, rpcFor } from "../src/shielded/v2/hyperevm";
import { OUTCOMES, settleTimeOf } from "../src/shielded/v2/outcomeKeeper";
import { type HlOutcome, nextListing } from "../src/shielded/v2/outcomeLister";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Hyperliquid info API's JSON
const info = async (body: object): Promise<any> => {
  const r = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`Hyperliquid info ${r.status}`);
  return r.json();
};
const open = (await info({ type: "outcomeMeta" })).outcomes as HlOutcome[];
const btc = Number((await info({ type: "allMids" }))["BTC"]);
if (!(btc > 0)) throw new Error("no BTC price from Hyperliquid");

const rpc = rpcFor(HYPEREVM.rpcUrl, 999);
const registry = new Contract(
  HYPEREVM.MarketRegistry,
  [
    "function marketIds() view returns (uint32[])",
    "function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))",
  ],
  rpc,
);
const desk = new Contract(HYPEREVM.OutcomeDesk, OUTCOMES, rpc);
const listed: number[] = []; // settle times of the listed, unresolved outcomes
const listedIds: number[] = [];
for (const id of ((await registry.getFunction("marketIds")()) as bigint[]).map(Number)) {
  const m = await registry.getFunction("market")(id);
  if (BigInt(m.kind) !== 4n) continue;
  const o = await desk.getFunction("outcomes")(id);
  if (!o.set) continue;
  listedIds.push(Number(o.outcome));
  if (!m.listed || (await desk.getFunction("resolutions")(id)).resolved) continue;
  const meta = open.find((x) => x.outcome === Number(o.outcome));
  const settles = meta ? settleTimeOf(meta.description) : null; // gone from outcomeMeta: HyperCore settled it
  if (settles !== null) listed.push(settles);
}

const now = Math.floor(Date.now() / 1000);
const iso = (s: number) => new Date(s * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
console.log(`${new Date().toISOString()} BTC $${btc.toFixed(0)}; listed questions settle ${listed.map(iso).join(", ") || "(none open)"}`);
const next = nextListing(open, listed, listedIds, btc, now);
if (!next) {
  console.log("  nothing to list: a question settles more than two days ahead, or next week's are not open on HyperCore yet");
  process.exit(0);
}
console.log(`  due: outcome ${next.outcome}, BTC above $${next.threshold} at ${iso(next.settles)}`);
if (!process.argv.includes("send")) process.exit(0);
execFileSync(process.execPath, ["scripts/list-outcome.ts", String(next.outcome), "send"], { stdio: "inherit" });

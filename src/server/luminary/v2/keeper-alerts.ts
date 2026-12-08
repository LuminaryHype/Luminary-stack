// V2 keeper liveness (every 5 minutes, from the nav job). The V2 keepers run on the owner's PC; the server checks from
// the chains what each must keep doing, so it alerts even when the PC itself is off:
//   crypto, stocks desks: the perps keeper (scripts/ticket-keeper.ts) keeps the next call of every listed perps market
//     scheduled one interval ahead (nextCallAt), so a desk whose newest call is already past has no working keeper.
//   outcomes desk: the same process keeps a call collecting for every listed outcome HyperCore has not settled yet (until
//     15 minutes before it settles), and proposes HyperCore's result once it has settled.
//   outcome listings: a listed question settling more than a day ahead, which the daily lister (scripts/outcome-lister.ts)
//     keeps by listing next week's two days before the open one settles.
//   lanes: the lane keeper (scripts/lane-keeper.ts, the same PC) attests every lane sent between Elysium and HyperEVM on
//     the other side within a minute or two, so a lane still unattested after 15 minutes means no working lane keeper.
//   spot desk (Elysium): the spot keeper (scripts/keeper-v2.ts) keeps a call of every listed market collecting, each at
//     the next full hour, so a newest call more than 10 minutes past means no working keeper.
// Each problem is reported once it has lasted its grace (a slow pass, HyperCore settling a little late), and once more
// when it clears, through the alert webhook (ALERT_WEBHOOK_URL, alerts.ts). Newest calls are read from the chains, not
// the log index, which can lag for hours. Before this covered outcomes and spot, the perps alert alone missed that on
// 8 Dec 2026 outcome 401 settled at 08:00 UTC with no resolution proposed, and the spot keeper was down for 4 hours.
import { Contract } from "ethers";
import D from "../../../../contracts/deployments/99901-v2.json";
import { HYPEREVM, rpcFor } from "@/shielded/v2/hyperevm";
import { OUTCOMES, settleTimeOf } from "@/shielded/v2/outcomeKeeper";
import { provider } from "../chain";
import { rpc } from "../db";
import { post } from "../alerts";

/** A condition that is wrong right now: `key` names it, reported once it has lasted `graceS` seconds. */
export interface Problem {
  key: string;
  text: string;
  graceS: number;
}
/** `seen`: each current problem's first sighting (unix seconds); `sent`: the problems already reported. */
export interface KeeperState {
  seen: Record<string, number>;
  sent: string[];
}

/** The alert lines due now and the state to keep: problems past their grace not yet reported, and reported ones gone. */
export function report(problems: Problem[], before: KeeperState, now: number) {
  const seen: Record<string, number> = {};
  for (const p of problems) seen[p.key] = before.seen[p.key] ?? now;
  const late = problems.filter((p) => now - seen[p.key]! >= p.graceS);
  const lines = [
    ...late.filter((p) => !before.sent.includes(p.key)).map((p) => `${p.key}: ${p.text}`),
    ...before.sent.filter((k) => seen[k] === undefined).map((k) => `${k}: back to normal`),
  ];
  const sent = [...new Set([...before.sent.filter((k) => seen[k] !== undefined), ...late.map((p) => p.key)])];
  return { lines, next: { seen, sent } };
}

/** The newest call's time: the desks keep calls in an array with no length getter, and calls(id) reverts past its end. */
export async function newestCall(t: Contract): Promise<number | null> {
  const has = (i: number) =>
    t.getFunction("calls")(i).then(
      () => true,
      (e: { code?: string }) => {
        if (e?.code === "CALL_EXCEPTION") return false; // past the end
        throw e; // a network error must not read as "no calls"
      },
    );
  if (!(await has(0))) return null;
  let lo = 0; // has(lo)
  let hi = 1;
  while (await has(hi)) {
    lo = hi;
    hi *= 2;
  } // has(lo), !has(hi)
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (await has(mid)) lo = mid;
    else hi = mid;
  }
  return Number((await t.getFunction("calls")(lo)).callTime);
}

const MARKET =
  "tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed)";
const REGISTRY = ["function marketIds() view returns (uint32[])", `function market(uint32) view returns (${MARKET})`];
const TICKET_CALLS = ["function calls(uint256) view returns (tuple(uint32 market,uint64 callTime,uint64 pinnedAt,uint64 refPx,uint16 live,bool settled,bool voided,bool hedged,bool netBuy,uint128 netAbs,uint256 intent))"];
const SPOT_CALL =
  "tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint64 refUsd, uint64 quoteUsd, uint16 bandBps, uint16 feeBps, uint16 live, uint16 maxOrders, bool settled, bool voided, address asset, address quote)";
const PERPS = [
  { name: "crypto", tickets: HYPEREVM.TicketDesk, book: HYPEREVM.TicketBook },
  { name: "stocks", tickets: HYPEREVM.StockTicketDesk, book: HYPEREVM.StockTicketBook },
].filter((d) => d.tickets && d.book);
export const LANES_CHECKED = 20;
const iso = (s: number) => new Date(s * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const PERPS_FIX = "check perps-keeper.err on the keeper PC, then restart it with run-perps.ps1";

/** The ids among `src`'s newest LANES_CHECKED lanes out that are neither refunded nor attested at `dest`. */
export async function stuckLanes(src: Contract, dest: Contract): Promise<number[]> {
  const count = Number(await src.getFunction("laneCount")());
  const stuck: number[] = [];
  for (let id = Math.max(0, count - LANES_CHECKED); id < count; id++) {
    const lane = String(await src.getFunction("outs")(id));
    if (/^0x0+$/.test(lane)) continue; // refunded
    if (Number(await dest.getFunction("status")(lane)) === 0) stuck.push(id);
  }
  return stuck;
}

/** What a YES share of a HIP-4 outcome settled to ("1.0", "0.0"), or null while HyperCore has not settled it. */
async function settledOutcome(outcome: number): Promise<string | null> {
  const s = (await info({ type: "settledOutcome", outcome })) as { settleFraction?: string | number } | null;
  return s?.settleFraction === undefined ? null : String(s.settleFraction);
}
async function info(body: object): Promise<unknown> {
  const r = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error(`Hyperliquid info ${r.status}`); // an outage must not read as "not settled"
  return r.json();
}

/** Every keeper problem visible from the chains right now (see the header). */
export async function keeperProblems(now: number): Promise<Problem[]> {
  const problems: Problem[] = [];
  const hevm = rpcFor(HYPEREVM.rpcUrl, HYPEREVM.chainId);
  const registry = new Contract(HYPEREVM.MarketRegistry, REGISTRY, hevm);
  const markets = [];
  for (const id of ((await registry.getFunction("marketIds")()) as bigint[]).map(Number)) markets.push({ id, ...(await registry.getFunction("market")(id)).toObject() });

  for (const d of PERPS) {
    const book = new Contract(d.book, ["function stepOf(uint32) view returns (uint128)"], hevm);
    let live = false; // a listed perps market on this desk's book: the keeper must be scheduling it
    for (const m of markets) if ([1n, 2n].includes(BigInt(m.kind)) && m.listed && BigInt(await book.getFunction("stepOf")(m.id)) > 0n) live = true;
    if (!live) continue;
    const t = await newestCall(new Contract(d.tickets, TICKET_CALLS, hevm));
    if (t === null || t < now)
      problems.push({ key: `${d.name} desk`, graceS: 600, text: `no call scheduled ahead (newest ${t === null ? "none" : iso(t)}): users cannot place orders. The perps keeper is down or its pass fails: ${PERPS_FIX}` });
  }

  const desk = new Contract(HYPEREVM.OutcomeDesk, OUTCOMES, hevm);
  let open = false; // a listed outcome HyperCore has not settled: the keeper must keep a call collecting
  let latest = 0; // the latest settle time of those
  let listing = false; // a listed outcome market, open or settled: the desk is in use, so a question should stay open
  const meta = ((await info({ type: "outcomeMeta" })) as { outcomes: { outcome: number; description: string }[] }).outcomes;
  for (const m of markets.filter((x) => BigInt(x.kind) === 4n)) {
    listing ||= m.listed;
    const r = await desk.getFunction("resolutions")(m.id);
    if (r.resolved) continue;
    const outcome = Number((await desk.getFunction("outcomes")(m.id)).outcome);
    const settled = await settledOutcome(outcome);
    if (settled === null) {
      if (!m.listed) continue;
      open = true;
      latest = Math.max(latest, settleTimeOf(meta.find((x) => x.outcome === outcome)?.description ?? "") ?? 0);
    } else if (r.proposedAt === 0n)
      problems.push({ key: `outcome market ${m.id}`, graceS: 1200, text: `HyperCore settled it (a YES share is worth ${settled}) but no resolution was proposed, so winners cannot be paid. The perps keeper's outcome pass is down or failing: ${PERPS_FIX}` });
  }
  // the daily lister (scripts/outcome-lister.ts) lists next week's question two days before the open one settles
  if (listing && latest < now + 86_400)
    problems.push({ key: "outcome listings", graceS: 3600, text: `no listed question settles more than a day ahead (${latest ? `the last at ${iso(latest)}` : "none open"}), so the outcomes page will soon have nothing to trade. The daily outcome lister has not listed next week's: check outcome-lister.log on the keeper PC, or run run-outcome-lister.ps1` });
  if (open) {
    const t = await newestCall(new Contract(HYPEREVM.OutcomeDesk, OUTCOMES, hevm));
    // grace: calls stop 15 minutes before an outcome settles, so a HyperCore settling a few minutes late is not an outage
    if (t === null || t < now)
      problems.push({ key: "outcomes desk", graceS: 1800, text: `no call scheduled ahead (newest ${t === null ? "none" : iso(t)}) while an outcome is open: users cannot place orders. The perps keeper's outcome pass is down or failing: ${PERPS_FIX}` });
  }

  const ely = provider();
  const spotRegistry = new Contract(D.MarketRegistry, REGISTRY, ely);
  let spotLive = false;
  for (const id of [1, 2, 3, 4]) if ((await spotRegistry.getFunction("market")(id)).listed) spotLive = true; // keeper-v2.ts's markets
  if (spotLive) {
    const pool = new Contract(D.PoolV2, ["function callCount() view returns (uint256)", `function calls(uint256) view returns (${SPOT_CALL})`], ely);
    const n = Number(await pool.getFunction("callCount")());
    const t = n ? Number((await pool.getFunction("calls")(n - 1)).callTime) : null;
    if (t === null || t < now - 600)
      problems.push({ key: "spot desk", graceS: 600, text: `no call scheduled since ${t === null ? "launch" : iso(t)}: users' spot orders wait. The spot keeper is down or its pass fails: check keeper.err on the keeper PC, then restart it with run-keeper.ps1` });
  }
  // lanes: the newest LANES_CHECKED of each direction. ponytail: a lane sent to some other desk or asset is never attested
  // by ours and reads as stuck (reported once); read its LaneOut event to tell them apart if that ever happens.
  const LANE_ABI = ["function laneCount() view returns (uint256)", "function outs(uint256) view returns (bytes32)", "function status(bytes32) view returns (uint8)"];
  const laneE = new Contract(D.LaneDeskE, LANE_ABI, ely);
  const laneH = new Contract(HYPEREVM.LaneDeskH, LANE_ABI, hevm);
  for (const [name, src, dest] of [["Elysium to HyperEVM", laneE, laneH], ["HyperEVM to Elysium", laneH, laneE]] as const) {
    for (const id of await stuckLanes(src, dest))
      problems.push({ key: `lane ${name} #${id}`, graceS: 900, text: `sent but not attested on the other side, so its owner cannot complete it. The lane keeper is down or failing: check lane-keeper.err on the keeper PC, then restart it with run-perps.ps1 (if the lane went to another desk or asset, ours never attests it: nothing to do)` });
  }
  return problems;
}

export async function watchKeepers() {
  const now = Math.floor(Date.now() / 1000); // the server's clock: a stalled chain must not hide an outage
  const problems = await keeperProblems(now);
  const saved = await rpc<Partial<KeeperState> | null>("lum_pool_get_state", { p_name: "v2_keepers" });
  const before: KeeperState = { seen: saved?.seen ?? {}, sent: saved?.sent ?? [] };
  const { lines, next } = report(problems, before, now);
  const sent = await post(lines.map((l) => `V2 keepers: ${l}`)).catch((e) => (console.error("alert webhook failed", String(e)), false));
  // not delivered while a webhook is set: keep the old state, so the alert goes out again next run
  const kept = lines.length && !sent && process.env["ALERT_WEBHOOK_URL"]?.trim() ? { seen: next.seen, sent: before.sent } : next;
  await rpc("lum_pool_put_state", { p_name: "v2_keepers", p_value: kept });
  return { problems: problems.map((p) => p.key), alerted: lines.length, sent };
}

// Monitoring (every 5 minutes, from the nav job): posts an alert to ALERT_WEBHOOK_URL when the Safe queues, executes or
// cancels anything on a timelock (48 hours before it can take effect: V1's, and V2's on Elysium and HyperEVM, where
// OutcomeAdmin's lister changing is reported too), when the timelock's roles or delay or the
// Safe's signers or threshold change, when an admin power is used on the pool, gate or desk, when a large amount leaves
// the pool, when the operator wallet runs low on gas, when an auction holding orders is voided (a stale price, a
// halted or re-scaled token, or nobody settled it), or when a worker step has stalled. The runbook for each alert is
// in SECURITY.md. Without ALERT_WEBHOOK_URL it only logs.
import { assetOf } from "@/lib/luminary-config";
import { unitOf } from "@/shielded/protocol";
import { HYPEREVM, rpcFor } from "@/shielded/v2/hyperevm";
import { Interface, formatEther } from "ethers";
import V2E from "../../../contracts/deployments/99901-v2.json";
import { provider, relayProvider } from "./chain";
import { rpc } from "./db";
import { deployment, operator, pool } from "./pool/contract";

const ADMIN = new Interface([
  "event OwnershipTransferStarted(address indexed from, address indexed to)",
  "event OwnershipTransferred(address indexed from, address indexed to)",
  "event MarketSet(address indexed token, address feed, uint256 unit, bool listed, uint256 capBps, uint256 maxAge)",
  "event MinLockSet(address indexed token, uint256 minLock)",
  "event FeeSet(bytes32 feeOwner, uint16 feeBps)",
  "event DepositsPausedSet(bool paused)",
  "event DepositFeeSet(address recipient, uint256 fee)",
  "event GateSet(address gate)",
  "event GuardianSet(address guardian)",
  "event DeskSet(address desk)",
  "event SchedulerSet(address indexed account, bool allowed)",
  "event AssociationRequiredSet(bool required)",
  "event PosterSet(address poster)",
  "event SanctionsSet(address sanctions)",
  "event Blocked(address indexed account, bool blocked)",
]);
// the owner chain: OpenZeppelin TimelockController and the Safe (v1.4.1) that controls it
const GOVERNANCE = new Interface([
  "event CallScheduled(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data, bytes32 predecessor, uint256 delay)",
  "event CallExecuted(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data)",
  "event Cancelled(bytes32 indexed id)",
  "event MinDelayChange(uint256 oldDuration, uint256 newDuration)",
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
  "event AddedOwner(address indexed owner)",
  "event RemovedOwner(address indexed owner)",
  "event ChangedThreshold(uint256 threshold)",
  "event ChangedGuard(address indexed guard)",
  "event EnabledModule(address indexed module)",
]);
const GOV_TOPICS: string[] = [];
GOVERNANCE.forEachEvent((ev) => GOV_TOPICS.push(ev.topicHash));
// OutcomeAdmin (who lists outcomes without the timelock, and each listing it makes) and the guardian halting a market
const LISTER = new Interface(["event ListerSet(address lister)", "event Listed(uint32 indexed id, uint32 indexed outcome)", "event MarketHalted(uint32 indexed id)"]);
const H_FAILS = 6; // HyperEVM reads failing this many runs in a row (30 minutes) are reported
const VOIDED = new Interface(["event AuctionVoided(uint256 indexed id)"]);
const OUTFLOW = new Interface(["event Transacted(bytes32 indexed nullifier0, bytes32 indexed nullifier1, address indexed asset, address to, uint256 released, address relayer, uint256 fee, bytes memo)"]);

const LOW_GAS_WEI = 20_000_000_000_000_000n; // 0.02 HYPE on Elysium: a few days of scheduling, pins and settlements
const LOW_RELAY_GAS_WEI = 5_000_000_000_000_000n; // 0.005 HYPE on HyperEVM: a few days of price relays
const LARGE_OUTFLOW_UNITS = 10n ** 6n * 10_000n; // 10,000 tokens of a 6-decimal asset; 18-decimal assets scale below
const MAX_RANGE = 49_000; // under the RPC's 50,000-block eth_getLogs limit
const H_RANGE = 9_999; // HyperEVM: about 2.8 hours of blocks, read in pieces of H_PIECE (the public RPC's limit)
const H_PIECE = 1_000;

interface AlertState {
  block: number;
  hblock?: number; // HyperEVM: the V2 timelock, Safe and OutcomeAdmin
  hfails?: number; // HyperEVM reads failed in a row
  lowGasSent?: boolean;
}

export async function post(lines: string[]) {
  if (lines.length === 0) return false;
  const text = `Luminary alert\n${lines.join("\n")}`;
  console.error(text);
  const url = process.env["ALERT_WEBHOOK_URL"]?.trim();
  if (!url) return false;
  // Slack/Discord/Telegram-bridge compatible body
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }), signal: AbortSignal.timeout(10_000) });
  return res.ok;
}

/** Checks the chain and the workers since the last run and posts any alert (see the header); returns what it saw. */
export async function watchAlerts() {
  const p = provider();
  const d = deployment();
  const head = await p.getBlockNumber();
  const state = (await rpc<AlertState | null>("lum_pool_get_state", { p_name: "alerts" })) ?? { block: head - 1 };
  const from = Math.max(state.block + 1, head - MAX_RANGE);
  const lines: string[] = [];

  if (from <= head) {
    const watched = [d.AuctionPool, d.ScreeningGate, d.RfqDesk];
    const adminTopics: string[] = [];
    ADMIN.forEachEvent((ev) => adminTopics.push(ev.topicHash));
    const logs = await p.getLogs({ address: watched, fromBlock: from, toBlock: head, topics: [adminTopics] });
    for (const l of logs) {
      const e = ADMIN.parseLog(l);
      if (e) lines.push(`admin: ${e.name}(${e.args.map(String).join(", ")}) on ${l.address} in tx ${l.transactionHash}`);
    }
    const gov = await p.getLogs({ address: [d.owner, d.safe, V2E.Timelock], fromBlock: from, toBlock: head, topics: [GOV_TOPICS] });
    for (const l of gov) governance(l, lines, "Elysium");
    const outs = await p.getLogs({ address: d.AuctionPool, fromBlock: from, toBlock: head, topics: [OUTFLOW.getEvent("Transacted")!.topicHash] });
    for (const l of outs) {
      const e = OUTFLOW.parseLog(l)!;
      const asset = String(e.args[2]).toLowerCase();
      const symbol = Object.entries(d.tokens).find(([, t]) => t.toLowerCase() === asset)?.[0];
      const scale = asset === "0x0000000000000000000000000000000000000000" ? 10n ** 12n : unitOf(assetOf(symbol ?? "")?.decimals ?? 6); // base units per micro-unit
      const out = BigInt(e.args[4]) + BigInt(e.args[6]);
      if (out >= LARGE_OUTFLOW_UNITS * scale) lines.push(`large outflow: ${out} base units of ${asset} to ${e.args[3]} in tx ${l.transactionHash}`);
    }
    // an empty auction voids at every call; one holding orders voids only when its price was stale, its token was
    // halted, paused or re-scaled, or nobody settled it in time: each is worth a look
    const voids = await p.getLogs({ address: d.AuctionPool, fromBlock: from, toBlock: head, topics: [VOIDED.getEvent("AuctionVoided")!.topicHash] });
    for (const l of voids) {
      const id = VOIDED.parseLog(l)!.args[0] as bigint;
      const a = await pool().getFunction("auctions")(id);
      if (Number(a.live) > 0) lines.push(`auction #${id} voided with ${a.live} orders (stale price, halted or re-scaled token, or not settled in time) in tx ${l.transactionHash}`);
    }
  }

  // HyperEVM: V2's timelock, the Safe there and OutcomeAdmin, through the paced provider (the public RPC rate-limits). A
  // failed read keeps its cursor and is retried next run; a range the job fell behind on is named, not skipped silently.
  let hblock = state.hblock;
  let hfails = 0;
  try {
    const hp = rpcFor(HYPEREVM.rpcUrl, 999);
    const hhead = await hp.getBlockNumber();
    const hfrom = Math.max((state.hblock ?? hhead - 1) + 1, hhead - H_RANGE);
    if (state.hblock !== undefined && hfrom > state.hblock + 1) {
      lines.push(`governance: HyperEVM blocks ${state.hblock + 1} to ${hfrom - 1} were not checked (the job fell behind): look at ${HYPEREVM.Timelock} and ${HYPEREVM.OutcomeAdmin} on the explorer`);
    }
    const topics = [...GOV_TOPICS];
    LISTER.forEachEvent((ev) => topics.push(ev.topicHash));
    for (let a = hfrom; a <= hhead; a += H_PIECE) {
      const range = { fromBlock: a, toBlock: Math.min(hhead, a + H_PIECE - 1) };
      const hlogs = await hp.getLogs({ address: [HYPEREVM.Timelock, HYPEREVM.Safe, HYPEREVM.OutcomeAdmin, HYPEREVM.MarketRegistry], ...range, topics: [topics] });
      for (const l of hlogs) {
        const e = LISTER.parseLog(l);
        if (e?.name === "ListerSet") lines.push(`governance: OutcomeAdmin lister set to ${e.args[0]} on HyperEVM in tx ${l.transactionHash}`);
        else if (e?.name === "Listed") lines.push(`outcome listed by the lister key: market ${e.args[0]} = HIP-4 outcome ${e.args[1]} in tx ${l.transactionHash} (check it is the daily task's weekly BTC question)`);
        else if (e) lines.push(`guardian: market ${e.args[0]} halted on HyperEVM in tx ${l.transactionHash}`);
        else governance(l, lines, "HyperEVM");
      }
    }
    hblock = hhead;
  } catch (e) {
    console.error("HyperEVM governance read failed, retried next run", String(e));
    hfails = (state.hfails ?? 0) + 1;
    if (hfails === H_FAILS) lines.push(`governance: reading the HyperEVM V2 timelock, Safe and OutcomeAdmin has failed ${hfails} runs in a row (${String(e).slice(0, 120)}): unwatched until it recovers, check ${HYPEREVM.Timelock} on the explorer`);
  }

  const [wei, relayWei] = await Promise.all([p.getBalance(operator().address), relayProvider().getBalance(operator().address)]);
  const low = wei < LOW_GAS_WEI || relayWei < LOW_RELAY_GAS_WEI;
  if (low && !state.lowGasSent) {
    lines.push(
      `operator ${operator().address} holds ${formatEther(wei)} HYPE on Elysium (alert below ${formatEther(LOW_GAS_WEI)}) and ${formatEther(relayWei)} HYPE on HyperEVM (alert below ${formatEther(LOW_RELAY_GAS_WEI)}): top it up, or relays, price updates, pins and settlements stop`,
    );
  }

  const cron = await rpc<Record<string, Record<string, { status: string; at: string }>>>("lum_cron_status", {});
  for (const [job, steps] of Object.entries(cron ?? {})) {
    for (const [step, r] of Object.entries(steps)) {
      const age = (Date.now() - Date.parse(r.at)) / 1000;
      if (job === "tick" && age > 15 * 60) lines.push(`worker tick/${step} has not run for ${Math.round(age / 60)} min`);
    }
  }

  const sent = await post(lines).catch((e) => (console.error("alert webhook failed", String(e)), false));
  // a webhook that failed keeps the cursor where it was, so the same alerts go out again next run
  const delivered = sent || lines.length === 0 || !process.env["ALERT_WEBHOOK_URL"]?.trim();
  const next: AlertState = delivered ? { block: head, hblock, hfails, lowGasSent: low } : state;
  await rpc("lum_pool_put_state", { p_name: "alerts", p_value: next });
  return { alerts: lines.length, sent, from, to: head };
}

function governance(l: { address: string; transactionHash: string; topics: readonly string[]; data: string }, lines: string[], chain: string) {
  const e = GOVERNANCE.parseLog(l);
  if (!e) return;
  const what = e.name === "CallScheduled" ? `${e.name}: ${e.args[2]} call ${String(e.args[4]).slice(0, 10)}, executable in ${Number(e.args[6]) / 3600} h` : `${e.name}(${e.args.map(String).join(", ")})`;
  lines.push(`governance: ${what} on ${l.address} (${chain}) in tx ${l.transactionHash}`);
}

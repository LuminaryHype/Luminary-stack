// Association set publisher. The approved labels are the settlement fee label plus every deposit whose depositor
// passes screening: not sanctioned (Chainalysis's sanctions oracle, read on Ethereum since Elysium has none; no key
// needed) and allowed by the screening gate (its blocklist). The operator (the gate's poster) publishes their root, and a
// withdrawal proves its label is in a recent root without saying which deposit it is. The list behind each root is
// kept so clients can build their membership path.
// Screening fails closed: a depositor is approved only after a clean check; while the oracle cannot be read, a new
// depositor stays out (their deposit can always ragequit back to them). Verdicts are kept and
// re-checked every SCREEN_EVERY_SEC, so a passing outage does not drop depositors already approved.
import { FEE_LABEL, aspLeaf, hex, ready, rootOf } from "@/shielded/protocol";
import { rpc } from "../db";
import { GATE_ABI, gate } from "./contract";
import { sendOperator } from "./sends";

const SCREEN_EVERY_SEC = 24 * 3_600;
const MAX_CHECKS_PER_RUN = 40; // API calls per run; the rest are screened on the next runs
// Chainalysis's sanctions oracle (same address on every chain it is deployed to); SANCTIONS_RPC_URL overrides the node
const SANCTIONS_ORACLE = "0x40C57923924B5c5c5455c48D93317139ADDaC8fb";
const SANCTIONS_RPC = "https://ethereum-rpc.publicnode.com";
const IS_SANCTIONED = "0xdf592f7d"; // isSanctioned(address)

export interface Association {
  root: string;
  labels: string[]; // decimal, in leaf order
}

interface Verdict {
  ok: boolean; // not sanctioned at `at`
  at: number; // unix seconds of the check
}

/** One address against the sanctions oracle: true when it is not sanctioned. Throws when the answer is not a clean bool. */
async function notSanctioned(address: string) {
  const data = IS_SANCTIONED + address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const res = await fetch(process.env["SANCTIONS_RPC_URL"]?.trim() || SANCTIONS_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: SANCTIONS_ORACLE, data }, "latest"] }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`sanctions oracle RPC ${res.status}`);
  const result = ((await res.json()) as { result?: string }).result;
  if (result !== "0x" + "0".repeat(64) && result !== "0x" + "0".repeat(63) + "1") throw new Error("sanctions oracle: unexpected reply");
  return result.endsWith("0");
}

/** Screening verdicts for `addresses`: cached, refreshed when older than SCREEN_EVERY_SEC, missing when never checked. */
export async function screen(addresses: string[]) {
  const now = Math.floor(Date.now() / 1000);
  const verdicts = (await rpc<Record<string, Verdict> | null>("lum_pool_get_state", { p_name: "screening" })) ?? {};
  const due = addresses.filter((a) => !verdicts[a] || now - verdicts[a]!.at > SCREEN_EVERY_SEC).slice(0, MAX_CHECKS_PER_RUN);
  const errors: string[] = [];
  for (const a of due) {
    try {
      verdicts[a] = { ok: await notSanctioned(a), at: now };
    } catch (e) {
      errors.push(`${a}: ${String((e as Error)?.message ?? e).slice(0, 80)}`); // keeps the last verdict, if any
    }
  }
  if (due.length) await rpc("lum_pool_put_state", { p_name: "screening", p_value: verdicts });
  return { verdicts, errors };
}

/** Posts a new association root when the approved deposit labels changed (ScreeningGate.postAssociationRoot). */
export async function publishAssociation() {
  const g = gate();
  const deposits = await rpc<{ from: string; label: string }[]>("lum_pool_deposit_labels", {});
  const depositors = [...new Set(deposits.map((d) => d.from.toLowerCase()))];
  const { verdicts, errors } = await screen(depositors);
  // ponytail: one allowed() call per distinct depositor each run; cache verdicts per block once depositors number thousands.
  const allowed = new Map(await Promise.all(depositors.map(async (a) => [a, Boolean(await g.getFunction("allowed")(a))] as const)));
  const approved = (a: string) => verdicts[a]?.ok === true && allowed.get(a) === true;
  const labels = [FEE_LABEL, ...deposits.filter((d) => approved(d.from.toLowerCase())).map((d) => BigInt(d.label))];
  const report = { labels: labels.length, unscreened: depositors.filter((a) => !verdicts[a]).length, ...(errors.length ? { error: errors.join("; ").slice(0, 300) } : {}) };

  await ready();
  const root = hex(rootOf(labels.map(aspLeaf)));
  if (root === String(await g.getFunction("latestAssociationRoot")()).toLowerCase()) return { idle: true, ...report };
  // recorded first: clients only use a root once the gate has it
  await rpc("lum_pool_put_association", { p_root: root, p_labels: labels.map(String) });
  const tx = await sendOperator(await g.getAddress(), GATE_ABI.encodeFunctionData("postAssociationRoot", [root]), "association");
  return tx ? { posted: root, tx, ...report } : { waiting: "an operator transaction is still pending", ...report };
}

/** The newest recorded association whose root the gate currently accepts, or null. */
export async function currentAssociation(): Promise<Association | null> {
  const g = gate();
  for (const a of await rpc<Association[]>("lum_pool_recent_associations", { p_limit: 8 })) {
    if (await g.getFunction("isAssociationRoot")(a.root)) return a;
  }
  return null;
}

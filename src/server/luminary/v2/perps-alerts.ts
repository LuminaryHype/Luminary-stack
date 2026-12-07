// V2 perps keeper liveness (every 5 minutes, from the nav job). The perps keeper (scripts/ticket-keeper.ts, on the
// owner's PC) keeps the next call of every listed market scheduled, so a desk whose newest call is more than 30 minutes
// in the past has no keeper: the PC is off, the process died, or it cannot pay gas. It went dark unnoticed from 5 to
// 7 Dec 2026. This reads each desk's newest call from the chain (not the log index, which can lag for hours) and
// alerts once when a desk goes dark and once when it is back, through the alert webhook (ALERT_WEBHOOK_URL, alerts.ts).
// Being checked from the server, it alerts even when the PC itself is off.
import { Contract } from "ethers";
import { HYPEREVM, rpcFor } from "@/shielded/v2/hyperevm";
import { rpc } from "../db";
import { post } from "../alerts";

export const STALE_AFTER_S = 30 * 60; // two call intervals
const DESKS: Record<string, string> = Object.fromEntries(
  Object.entries({ crypto: HYPEREVM.TicketDesk, stocks: HYPEREVM.StockTicketDesk }).filter(([, a]) => a),
);
const CALLS = ["function calls(uint256) view returns (tuple(uint32 market,uint64 callTime,uint64 pinnedAt,uint64 refPx,uint16 live,bool settled,bool voided,bool hedged,bool netBuy,uint128 netAbs,uint256 intent))"];

/** Desks to report: `dark` names those whose newest call (unix seconds, null = none ever) is too old. */
export function darkDesks(newest: Record<string, number | null>, now: number) {
  return Object.keys(newest).filter((d) => newest[d] === null || newest[d]! < now - STALE_AFTER_S).sort();
}

/** The newest call's time: TicketDesk keeps calls in an array with no length getter, and calls(id) reverts past its end. */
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

export async function watchPerpsKeeper() {
  const chain = rpcFor(HYPEREVM.rpcUrl, HYPEREVM.chainId);
  const now = Math.floor(Date.now() / 1000); // the server's clock: a stalled chain must not hide an outage
  const newest: Record<string, number | null> = {};
  for (const [name, address] of Object.entries(DESKS)) newest[name] = await newestCall(new Contract(address, CALLS, chain));
  const dark = darkDesks(newest, now);
  const before = (await rpc<{ dark: string[] } | null>("lum_pool_get_state", { p_name: "perps_keeper" }))?.dark ?? [];
  const lines = [
    ...dark.filter((d) => !before.includes(d)).map((d) => `${d} desk: ${newest[d] === null ? "no call was ever scheduled" : `newest call was at ${new Date(newest[d]! * 1000).toISOString()}`}. The perps keeper is not running: start it with run-perps.ps1 on the keeper PC`),
    ...before.filter((d) => !dark.includes(d)).map((d) => `${d} desk: calls are being scheduled again`),
  ];
  const sent = await post(lines.map((l) => `perps keeper: ${l}`)).catch((e) => (console.error("alert webhook failed", String(e)), false));
  // not delivered while a webhook is set: keep the old state, so the alert goes out again next run
  if (lines.length && !sent && process.env["ALERT_WEBHOOK_URL"]?.trim()) return { newest, dark, sent };
  await rpc("lum_pool_put_state", { p_name: "perps_keeper", p_value: { dark } });
  return { newest, dark, sent };
}

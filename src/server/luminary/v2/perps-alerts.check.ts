// bun src/server/luminary/v2/perps-alerts.check.ts: which perps desks count as dark (their keeper not scheduling calls).
import assert from "node:assert/strict";
import type { Contract } from "ethers";
import { STALE_AFTER_S, darkDesks, newestCall } from "./perps-alerts";

const now = 1_800_000_000;
assert.deepEqual(darkDesks({ crypto: now + 600, stocks: now + 600 }, now), [], "next calls scheduled ahead: healthy");
assert.deepEqual(darkDesks({ crypto: now - STALE_AFTER_S + 1 }, now), [], "a call just past, within two intervals: healthy");
assert.deepEqual(darkDesks({ crypto: now - STALE_AFTER_S - 1, stocks: now + 60 }, now), ["crypto"], "stale newest call: dark");
assert.deepEqual(darkDesks({ stocks: null, crypto: now }, now), ["stocks"], "no call ever: dark");
// a fake desk with n calls: calls(i) reverts past the end, as TicketDesk does; a network error is not "no calls"
const desk = (n: number, broken = false) =>
  ({
    getFunction: () => async (i: number) => {
      assert.ok(Number.isInteger(i), `asked for call ${i}`);
      if (broken) throw new Error("rate limited");
      if (i >= n) throw Object.assign(new Error("revert"), { code: "CALL_EXCEPTION" });
      return { callTime: 1000 + i };
    },
  }) as unknown as Contract;
for (const n of [0, 1, 2, 3, 5, 8, 33]) assert.equal(await newestCall(desk(n)), n ? 1000 + n - 1 : null, `${n} calls`);
await assert.rejects(newestCall(desk(4, true)), /rate limited/, "a network error is thrown, not read as no calls");
console.log("perps-alerts: ok");

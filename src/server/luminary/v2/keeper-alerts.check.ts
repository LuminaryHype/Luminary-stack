// bun src/server/luminary/v2/keeper-alerts.check.ts: when a V2 keeper problem is reported, and the newest-call search.
import assert from "node:assert/strict";
import type { Contract } from "ethers";
import { type KeeperState, type Problem, newestCall, report } from "./keeper-alerts";

const t0 = 1_800_000_000;
const desk: Problem = { key: "crypto desk", text: "down", graceS: 600 };
const fresh: KeeperState = { seen: {}, sent: [] };
let r = report([], fresh, t0);
assert.deepEqual([r.lines, r.next], [[], fresh], "healthy: nothing");
r = report([desk], fresh, t0);
assert.deepEqual(r.lines, [], "a new problem waits out its grace");
assert.deepEqual(r.next, { seen: { "crypto desk": t0 }, sent: [] });
r = report([desk], r.next, t0 + 599);
assert.deepEqual(r.lines, [], "still within its grace");
r = report([desk], r.next, t0 + 600);
assert.deepEqual(r.lines, ["crypto desk: down"], "past its grace: reported");
r = report([desk], r.next, t0 + 900);
assert.deepEqual(r.lines, [], "reported once");
r = report([], r.next, t0 + 1200);
assert.deepEqual(r.lines, ["crypto desk: back to normal"], "cleared: reported once more");
assert.deepEqual(r.next, fresh);
r = report([desk], { seen: { "crypto desk": t0 }, sent: [] }, t0 + 60);
r = report([], r.next, t0 + 120);
assert.deepEqual([r.lines, r.next], [[], fresh], "a blip shorter than its grace: never reported");
r = report([desk, { key: "outcome market 401", text: "unresolved", graceS: 1200 }], { seen: { "crypto desk": t0, "outcome market 401": t0 }, sent: [] }, t0 + 700);
assert.deepEqual(r.lines, ["crypto desk: down"], "each problem has its own grace");
assert.deepEqual(r.next.sent, ["crypto desk"]);

// a fake desk with n calls: calls(i) reverts past the end, as the desks do; a network error is not "no calls"
const fake = (n: number, broken = false) =>
  ({
    getFunction: () => async (i: number) => {
      assert.ok(Number.isInteger(i), `asked for call ${i}`);
      if (broken) throw new Error("rate limited");
      if (i >= n) throw Object.assign(new Error("revert"), { code: "CALL_EXCEPTION" });
      return { callTime: 1000 + i };
    },
  }) as unknown as Contract;
for (const n of [0, 1, 2, 3, 5, 8, 33]) assert.equal(await newestCall(fake(n)), n ? 1000 + n - 1 : null, `${n} calls`);
await assert.rejects(newestCall(fake(4, true)), /rate limited/, "a network error is thrown, not read as no calls");
console.log("keeper-alerts: ok");

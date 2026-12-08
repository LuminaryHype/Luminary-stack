// bun src/server/luminary/v2/keeper-alerts.check.ts: when a V2 keeper problem is reported, and the newest-call search.
import assert from "node:assert/strict";
import type { Contract } from "ethers";
import { type KeeperState, LANES_CHECKED, type Problem, newestCall, report, stuckLanes } from "./keeper-alerts";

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
// lanes: a source desk with lanes out (0 = refunded) and a destination's statuses (0 = not attested)
const ZERO = "0x" + "0".repeat(64);
const h = (i: number) => "0x" + i.toString(16).padStart(64, "0");
const fn = (f: (x: never) => unknown) => ({ getFunction: () => async (x: never) => f(x) }) as unknown as Contract;
const outs = [h(1), ZERO, h(3), h(4)];
const src = { getFunction: (n: string) => async (i: number) => (n === "laneCount" ? outs.length : outs[i]) } as unknown as Contract;
const status: Record<string, number> = { [h(1)]: 2, [h(3)]: 1 };
assert.deepEqual(await stuckLanes(src, fn((x: string) => status[x] ?? 0)), [3], "refunded, completed and attested lanes are fine; the unattested one is stuck");
assert.deepEqual(await stuckLanes(fn(() => 0), fn(() => 0)), [], "no lanes ever");
const many = { getFunction: (n: string) => async (i: number) => (n === "laneCount" ? 50 : h(i + 1)) } as unknown as Contract;
const seen = await stuckLanes(many, fn(() => 0));
assert.deepEqual([seen.length, seen[0]], [LANES_CHECKED, 50 - LANES_CHECKED], "only the newest lanes are read");
console.log("keeper-alerts: ok");

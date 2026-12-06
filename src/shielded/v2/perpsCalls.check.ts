// bun src/shielded/v2/perpsCalls.check.ts: the perps call history from the ticket desk's events: settled, voided and
// clearing calls, orders counted net of reclaims, prices and sizes out of micro-units, sign of the net from the hedge.
import assert from "node:assert/strict";
import type { Log } from "ethers";
import { CALL_EVENTS, CALL_TOPICS, CANCEL_LEAD, SETTLE_DEADLINE, clock, exitHit, exitProblem, nextCallAt, pastCalls, positionKey, takeBack } from "./perpsCalls";

let n = 0;
const log = (name: string, args: unknown[]) => {
  const { topics, data } = CALL_EVENTS.encodeEventLog(name, args);
  n++;
  return { topics, data, blockNumber: 100 + n, index: 0 } as unknown as Log;
};
const C = "0x" + "11".repeat(32);
const logs = [
  log("CallScheduled", [1, 201, 1000]),
  log("CallScheduled", [2, 202, 1000]),
  log("CallScheduled", [3, 201, 1900]),
  log("CallScheduled", [4, 201, 9999]), // not due yet
  ...[0, 1, 2].map((s) => log("OrderResting", [1, s, C, false, "0x"])),
  log("OrderReclaimed", [1, 2, C, true]), // cancelled before the call
  log("OrderResting", [2, 0, C, false, "0x"]),
  log("CallHedged", [1, -410n, 7]),
  log("CallSettled", [1, 93_250_500_000n, 410n, 400n, 93_240_000_000n, 0, 0, "0x"]),
  log("OrderReclaimed", [1, 0, C, false]), // after settling: not a cancel, still filled
  log("CallVoided", [2]),
];
assert.equal(CALL_TOPICS.length, 6);
const calls = pastCalls(logs.reverse(), 2000); // any order in, chain order used
assert.deepEqual(
  calls.map((c) => [c.id, c.status]),
  [
    [3, "settling"],
    [2, "voided"],
    [1, "settled"],
  ],
  "due calls only, newest first (same time: the later id first)",
);
const s = calls.find((c) => c.id === 1)!;
assert.equal(s.orders, 2, "three resting, one cancelled before it");
assert.equal(s.refPx, 93_250.5);
assert.equal(s.net, -0.00041, "a net sell, its sign from the hedge");
assert.equal(s.hedged, 0.0004);
assert.equal(s.hedgePx, 93_240);
assert.equal(calls.find((c) => c.id === 2)!.orders, null, "a voided call shows no count");
assert.equal(pastCalls(logs, 2000, 1).length, 1, "limit");

// the countdown
assert.deepEqual(nextCallAt(1800, 900, 1500), { at: 1800, scheduled: true });
assert.deepEqual(nextCallAt(null, 900, 1500), { at: 1800, scheduled: false }, "not scheduled yet: the next quarter hour");
assert.deepEqual(nextCallAt(900, 900, 1500), { at: 1800, scheduled: false }, "a past call is not the next one");
assert.deepEqual(nextCallAt(null, 900, 1800), { at: 2700, scheduled: false }, "on the boundary: the one after");
assert.equal(clock(245), "4:05");
assert.equal(clock(3723), "1:02:03");
assert.equal(clock(-3), "0:00");
console.log("perpsCalls.check: ok (settled, voided and clearing calls from the ticket desk's events; the next-call countdown)");

// taking an order back
const call = (o: Partial<{ settled: boolean; voided: boolean; pinnedAt: number; callTime: number }>) => ({ settled: false, voided: false, pinnedAt: 0, callTime: 1800, ...o });
assert.equal(takeBack(call({}), 1500), "cancel", "collecting: cancel");
assert.equal(takeBack(call({}), 1800 - CANCEL_LEAD), null, "too close to the call to cancel");
assert.equal(takeBack(call({}), 1900), null, "due but not pinned yet: wait");
assert.equal(takeBack(call({ voided: true }), 1900), "reclaim", "voided: reclaim");
assert.equal(takeBack(call({ pinnedAt: 1810 }), 1810 + SETTLE_DEADLINE - 1), null, "pinned: wait for the settlement");
assert.equal(takeBack(call({ pinnedAt: 1810 }), 1810 + SETTLE_DEADLINE), "abandon", "unsettled past the deadline: abandon, then reclaim");
assert.equal(takeBack(call({ pinnedAt: 1810, settled: true }), 99999), null, "settled: nothing to take back");
console.log("perpsCalls.check: take-back ok");

// exits watched in the browser: a long stops below and takes profit above the mark, a short the other way
{
  const e = { stop: 58_000, take: 63_000 };
  assert.equal(exitHit(true, 60_000, e), null);
  assert.equal(exitHit(true, 58_000, e), "stop", "a long's stop: at or below");
  assert.equal(exitHit(true, 63_500, e), "take", "a long's take-profit: at or above");
  const s = { stop: 63_000, take: 58_000 };
  assert.equal(exitHit(false, 63_000, s), "stop", "a short's stop: at or above");
  assert.equal(exitHit(false, 57_000, s), "take", "a short's take-profit: at or below");
  assert.equal(exitHit(false, 60_000, {}), null, "nothing set");
  assert.equal(exitProblem(true, 60_000, e), null);
  assert.match(exitProblem(true, 60_000, { stop: 61_000 })!, /below/, "a long's stop above the mark would fire at once");
  assert.match(exitProblem(false, 60_000, { take: 61_000 })!, /below/);
  assert.match(exitProblem(true, 60_000, { take: 0 })!, /take-profit/);
  const p = { market: 201, long: true, entryPx: 60_000_000_000n, paid0: [5n, 7n] as [bigint, bigint] };
  assert.equal(positionKey(p), positionKey({ ...p, qty: 1n, margin: 9n } as typeof p), "size and margin are not in the key");
  assert.notEqual(positionKey(p), positionKey({ ...p, long: false }));
}
console.log("perpsCalls.check: exits ok");

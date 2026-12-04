// bun src/shielded/v2/perpsCalls.check.ts: the perps call history from the ticket desk's events: settled, voided and
// clearing calls, orders counted net of reclaims, prices and sizes out of micro-units, sign of the net from the hedge.
import assert from "node:assert/strict";
import type { Log } from "ethers";
import { CALL_EVENTS, CALL_TOPICS, clock, nextCallAt, pastCalls } from "./perpsCalls";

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

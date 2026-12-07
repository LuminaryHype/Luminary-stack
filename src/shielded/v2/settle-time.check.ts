// bun src/shielded/v2/settle-time.check.ts: settleTimeOf reads a HIP-4 outcome's settle time only from its one `time`
// field, and refuses (null) anything else, so a deployer's description cannot stretch the keeper's calls past settlement.
import assert from "node:assert/strict";
import { nextCallAt, settleTimeOf } from "./outcomeKeeper";

const at = Date.UTC(2026, 11, 8, 6, 30) / 1000;
assert.equal(settleTimeOf("perp:xyz:SKHX|threshold:937.61|time:20261208-0630"), at);
assert.equal(settleTimeOf("perp:HYPE|priceDescription:x time:20300101-0000|time:20261208-0630"), at, "a decoy inside another field is ignored");
assert.equal(settleTimeOf("perp:HYPE|time:20261208-0630|time:20300101-0000"), null, "two time fields");
assert.equal(settleTimeOf("perp:HYPE|time:20261208-0630x"), null, "trailing text");
assert.equal(settleTimeOf("perp:HYPE|time:20261332-2599"), null, "not a real date");
assert.equal(settleTimeOf("competition:UEFA|scheduledStart:20261208-1745"), null, "no time field");
console.log("settle-time.check: ok");

// nextCallAt: the next boundary with no call yet; one more boundary once the only call ahead is within an interval
const now = Date.UTC(2026, 11, 7, 20, 5) / 1000;
assert.equal(nextCallAt(now, 900), Date.UTC(2026, 11, 7, 20, 15) / 1000, "none: the next boundary");
assert.equal(nextCallAt(Date.UTC(2026, 11, 7, 20, 14, 30) / 1000, 900), Date.UTC(2026, 11, 7, 20, 30) / 1000, "none, under a minute away: the one after");
assert.equal(nextCallAt(now, 900, now + 600), now + 600 + 900, "one ahead, within an interval: the one after it");
assert.equal(nextCallAt(now, 900, now + 1500), null, "already one beyond the next interval");
console.log("next-call.check: ok");

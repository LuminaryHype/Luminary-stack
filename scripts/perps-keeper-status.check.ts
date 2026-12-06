// bun scripts/perps-keeper-status.check.ts: keeperState, which the perps page uses to show a market's calls as running,
// late or paused from public events alone (15-minute calls).
import assert from "node:assert/strict";
import { keeperState } from "../src/shielded/v2/perpsCalls";

const I = 900;
const now = 1_000_000;
assert.equal(keeperState(now + 600, null, I, now), "running", "next call scheduled ahead");
assert.equal(keeperState(now - 60, null, I, now), "running", "last call just passed, next not yet scheduled");
assert.equal(keeperState(now - I - 299, null, I, now), "running", "inside the grace");
assert.equal(keeperState(now - I - 301, null, I, now), "paused", "a slot missed past the grace");
assert.equal(keeperState(null, null, I, now), "paused", "nothing scheduled in the window read");
assert.equal(keeperState(now + 600, now - 1199, I, now), "running", "a call settling for under 20 minutes");
assert.equal(keeperState(now + 600, now - 1201, I, now), "late", "a call settling for over 20 minutes");
assert.equal(keeperState(now - 5000, now - 5000, I, now), "paused", "paused wins over late");
console.log("perps-keeper-status.check: ok");

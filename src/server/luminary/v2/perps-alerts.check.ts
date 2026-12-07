// bun src/server/luminary/v2/perps-alerts.check.ts: which perps desks count as dark (their keeper not scheduling calls).
import assert from "node:assert/strict";
import { DARK_AFTER_S, darkDesks } from "./perps-alerts";

const now = 1_800_000_000;
assert.deepEqual(darkDesks({ crypto: now + 600, stocks: now + 600 }, now), [], "next calls scheduled ahead: healthy");
assert.deepEqual(darkDesks({ crypto: now - DARK_AFTER_S + 1 }, now), [], "a call just past, within two intervals: healthy");
assert.deepEqual(darkDesks({ crypto: now - DARK_AFTER_S - 1, stocks: now + 60 }, now), ["crypto"], "stale newest call: dark");
assert.deepEqual(darkDesks({ stocks: null, crypto: now }, now), ["stocks"], "no call ever: dark");
console.log("perps-alerts: ok");

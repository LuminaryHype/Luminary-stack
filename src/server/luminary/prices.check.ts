// bun src/server/luminary/prices.check.ts
// The pin hold: wait for a lagging feed's ticket, but never longer than PIN_HOLD_SEC past the call.
import assert from "node:assert/strict";
import { PIN_HOLD_SEC, holdPin } from "./prices";

const BTC = "0xfa7BF66912bcf7626ef9e5926a9732De5b4E231a";
const USDC = "0x8020D819290278E51F79848EC641704d004AF472";
const lagging = new Set([BTC.toLowerCase()]);
const call = 1_800_000_000;

assert.equal(holdPin([BTC, USDC], lagging, call, call), true); // the asset's feed lags: hold (any address case)
assert.equal(holdPin([USDC, BTC], lagging, call, call + PIN_HOLD_SEC - 1), true); // the quote side counts too
assert.equal(holdPin([BTC, USDC], lagging, call, call + PIN_HOLD_SEC), false); // the hold has a limit
assert.equal(holdPin([USDC], lagging, call, call), false); // feeds that are current: pin
assert.equal(holdPin([BTC, USDC], new Set(), call, call), false); // nothing lags: pin
assert.equal(holdPin([USDC], null, call, call), true); // lag unknown (an RPC down): hold
assert.equal(holdPin([USDC], null, call, call + PIN_HOLD_SEC), false); // and still only up to the limit
console.log("prices.check: ok");

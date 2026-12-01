// bun src/lib/alerts.check.ts: settlement alert texts
import assert from "node:assert/strict";
import { settlementAlert } from "./alerts";

const o = { status: "settled", side: "BUY", symbol: "WHYPE", filled: "0.5", pStar: "68.7", rolled: false };
assert.equal(settlementAlert("pinned", o), "Bought 0.5 WHYPE at 68.7 USD.");
assert.equal(settlementAlert("open", { ...o, side: "SELL", rolled: true }), "Sold 0.5 WHYPE at 68.7 USD; the rest rolls to the next call.");
assert.equal(settlementAlert("pinned", { ...o, filled: "0" }), "Not filled; your lock comes back as a note.");
assert.equal(settlementAlert("pinned", { ...o, filled: "0", rolled: true }), "Not filled; it rolls to the next call.");
assert.match(settlementAlert("pinned", { ...o, status: "void" })!, /voided/);
assert.match(settlementAlert("open", { ...o, status: "cancelled" })!, /back in your treasury/);
assert.equal(settlementAlert(undefined, o), null, "a new order is not an event");
assert.equal(settlementAlert("settled", o), null, "no change, no alert");
assert.equal(settlementAlert("void", { ...o, status: "reclaimed" }), null, "only orders leaving open or pinned");
console.log("alerts.check: ok");

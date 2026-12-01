// bun src/lib/alerts.check.ts: settlement alert texts, which must never reveal an order's details
import assert from "node:assert/strict";
import { settlementAlert } from "./alerts";

assert.match(settlementAlert("pinned", { status: "settled" })!, /settled/);
assert.match(settlementAlert("pinned", { status: "void" })!, /voided/);
assert.match(settlementAlert("open", { status: "cancelled" })!, /back in your treasury/);
assert.equal(settlementAlert(undefined, { status: "settled" }), null, "a new order is not an event");
assert.equal(settlementAlert("settled", { status: "settled" }), null, "no change, no alert");
assert.equal(settlementAlert("void", { status: "reclaimed" }), null, "only orders leaving open or pinned");
// nothing an OS notification centre could leak: no digits (sizes, prices, auction ids) and no market symbols
for (const status of ["settled", "void", "cancelled", "reclaimed"]) {
  const text = settlementAlert("pinned", { status })!;
  assert.doesNotMatch(text, /\d|WHYPE|UBTC|UETH|USOL|USDC|BUY|SELL|bought|sold/i, text);
}
console.log("alerts.check: ok");

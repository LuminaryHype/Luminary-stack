// bun src/shielded/v2/ticketNotes.check.ts: the browser-safe perps commitments (ticketNotes.ts) equal the clearing
// engine's (ticketClear.ts) for opens, closes and ticket notes.
import assert from "node:assert/strict";
import { ready } from "../protocol";
import * as C from "./ticketClear";
import * as N from "./ticketNotes";

await ready();
const open: N.TicketOrder = {
  owner: 11n,
  salt: 22n,
  label: 33n,
  close: false,
  long: true,
  qty: 500_000n,
  limitUsd: 61_000_000_000n,
  margin: 3_000_000_000n,
  entryPx: 0n,
  paid0: [0n, 0n],
  bucket: 0n,
  gen: 0n,
};
const close: N.TicketOrder = {
  ...open,
  close: true,
  long: false,
  limitUsd: 0n,
  entryPx: 60_000_000_000n,
  paid0: [5n, 7n],
  bucket: 177n,
  gen: 2n,
};
for (const o of [open, close]) assert.equal(N.commitTicketOrder(o, 3n), C.commitTicketOrder(o, 3n));
assert.equal(N.closeOrder(close, 3n), C.closeOrder(close, 3n));
assert.equal(
  N.ticketNote(3n, true, 1n, 2n, 3n, [4n, 5n], 6n, 7n, 8n, 9n, 10n),
  C.ticketNote(3n, true, 1n, 2n, 3n, [4n, 5n], 6n, 7n, 8n, 9n, 10n),
);
// the market and the limit are bound: another market or limit gives another commitment
assert.notEqual(N.commitTicketOrder(open, 3n), N.commitTicketOrder(open, 4n));
assert.notEqual(N.commitTicketOrder(open, 3n), N.commitTicketOrder({ ...open, limitUsd: open.limitUsd + 1n }, 3n));
assert.notEqual(N.closeOrder(close, 3n), N.closeOrder(close, 4n));
console.log("ticketNotes.check: ok");

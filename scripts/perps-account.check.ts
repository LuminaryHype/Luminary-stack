// bun scripts/perps-account.check.ts [rpc]: V2 private perps, the user's side against the perps keeper, on the local
// chain (scripts/perps-local.ts: HyperCore simulated on anvil, the margin perp 201 on BTC at $60,000), real proofs
// throughout. Two fresh V2LiveAccounts on PoolV2H deposit margin and trade only through their own methods: A opens a
// 0.05 BTC long ($600), B a 0.02 BTC short ($400) in one call (openPerp: ticket_order, sealed to the keeper's operator
// key); HyperCore fills two thirds of the net, so A gets 0.04 BTC and a $120 margin refund. A's syncPerps finds exactly
// that position and its refund next to its placement change. A then closes at $61,000 (closePerp) and its syncPerps
// finds no position and a $520 payout ($480 margin + $40 gain); balances match. Then taking orders back
// (takeBackPerp: ticket_reclaim): A cancels an open before its call and gets its margin back; in a call that needs three
// orders and gets two, so it is voided, A takes back an open (margin) and B a close (its short, unchanged).
import assert from "node:assert/strict";
import { KEY_MESSAGE, keysFromSignature } from "../src/shielded/crypto";
import { V2LiveAccount } from "../src/shielded/v2/account";
import { Contract, Interface, ZeroAddress } from "ethers";
import { appendQueued } from "../src/shielded/v2/keeper";
import { takeBack } from "../src/shielded/v2/perpsCalls";
import { pinDue, scheduleTicketCall } from "../src/shielded/v2/ticketKeeper";
import { NOTE_KIND } from "../src/shielded/v2/notes";
import { ticketValue } from "../src/shielded/v2/tickets";
import { PERP, REF, STEP, perpsLocal } from "./perps-local";

const L = await perpsLocal(process.argv[2]);
const { POOL, TD, DESK, operator, operatorPq } = L;
const USDC = BigInt(L.USDC);
const MARGIN = NOTE_KIND.Margin;
const account = async (usdc: bigint) => {
  const { w, send } = await L.wallet(usdc);
  const keys = keysFromSignature(await w.signMessage(KEY_MESSAGE));
  const deps = {
    rpcUrl: L.provider._getConnection().url,
    chainId: 31337,
    pool: POOL,
    send,
    prove: L.prove,
    operatorViewPub: operator.viewPub,
    operatorPqPub: operatorPq,
  };
  return () => new V2LiveAccount(keys, w.address, deps).sync();
};
const openA = await account(1_000_000_000n);
const openB = await account(500_000_000n);

// margin in: 1,000 and 500 USDC
await (await openA()).deposit(USDC, 1_000_000_000n, MARGIN);
await (await openB()).deposit(USDC, 500_000_000n, MARGIN);
await appendQueued(L.tree);
let A = await openA();
const B = await openB();
assert.equal(A.balance(USDC, MARGIN).spendable, 1_000_000_000n);
assert.equal(B.balance(USDC, MARGIN).spendable, 500_000_000n);

// call 1: A long 0.05 BTC with $600, B short 0.02 BTC with $400; HyperCore fills 2,000 of the 3,000 lots of net
const r1 = await L.runCall(
  async (id) => {
    await A.openPerp(TD, id, {
      long: true,
      qty: 50_000n,
      limitUsd: 61_000_000_000n,
      margin: 600_000_000n,
    });
    await B.openPerp(TD, id, {
      long: false,
      qty: 20_000n,
      limitUsd: 59_000_000_000n,
      margin: 400_000_000n,
    });
  },
  REF,
  (lots) => (lots * 2n) / 3n,
);
assert.equal(r1.hedge.net, 30_000n);
assert.equal(r1.settled.filledAbs, 20_000n, "two thirds of the net filled");
A = await (await openA()).syncPerps(TD);
assert.equal(A.positions.length, 1, "exactly one position");
const pos = A.positions[0]!;
assert.deepEqual(
  [pos.market, pos.long, pos.qty, pos.entryPx, pos.margin, pos.inTree],
  [PERP, true, 40_000n, REF, 480_000_000n, true],
  "0.04 BTC long at $60,000 with $480 of its margin",
);
assert.equal(pos.opened?.call, r1.id, "the call it opened in");
assert.equal(pos.opened?.at, Number((await L.T.getFunction("calls")(r1.id)).callTime), "and that call's time");
const notes = A.notes
  .filter((n) => n.kind === MARGIN && !n.spent)
  .map((n) => n.amount)
  .sort();
assert.deepEqual(
  notes,
  [120_000_000n, 400_000_000n],
  "the $120 refund of the unfilled part, next to the $400 placement change",
);
assert.equal(A.balance(USDC, MARGIN).spendable, 520_000_000n);
assert.equal(A.perpOrders.length, 1);
assert.ok(A.perpOrders[0]!.settled);
const Bs = await (await openB()).syncPerps(TD);
assert.deepEqual(
  Bs.positions.map((p) => [p.long, p.qty, p.margin]),
  [[false, 20_000n, 400_000_000n]],
  "B's short filled whole",
);
assert.equal(Bs.balance(USDC, MARGIN).spendable, 100_000_000n);

// call 2: BTC at $61,000, A closes the whole position
await L.prices(61_000_000_000n);
await L.pay(DESK, 100_000_000n); // the hedge's gains, back on HyperEVM
const pre = await L.balance(POOL);
const paid = ((await L.T.getFunction("paid")(PERP)) as bigint[]).map(BigInt);
const r2 = await L.runCall((id) => A.closePerp(TD, id, pos), 61_000_000_000n);
assert.equal(r2.hedge.net, -40_000n, "the close sells the whole position");
const payout = ticketValue(true, pos.qty, pos.entryPx, pos.margin, pos.paid0, 61_000_000_000n, [
  paid[0]!,
  paid[1]!,
]);
assert.equal(payout, 520_000_000n, "$480 margin + $40 gain (no funding accrued between the calls)");
assert.deepEqual([r2.settled.payouts, r2.settled.released], [payout, pos.margin]);
assert.equal(
  (await L.balance(POOL)) - pre,
  payout - pos.margin,
  "the pool holds the winner's gain beyond the freed margin",
);
A = await (await openA()).syncPerps(TD);
assert.equal(A.positions.length, 0, "no position left");
assert.deepEqual(
  A.perpHistory.map((h) => [h.how, h.long, h.qty, h.entryPx, h.exitPx, h.margin, h.payout, h.call]),
  [["closed", true, pos.qty, REF, 61_000_000_000n, pos.margin, payout, r2.id]],
  "the close is in the history: $480 in, $520 back",
);
assert.ok(
  A.notes.some((n) => n.kind === MARGIN && n.amount === payout && n.inTree && !n.spent),
  "the payout is a margin note in the tree",
);
assert.equal(A.balance(USDC, MARGIN).spendable, 520_000_000n + payout, "change + refund + payout");
assert.equal(A.perpOrders.length, 2);
await L.prices(REF);

// call 3: A opens and cancels before the call; its $200 margin comes back
const before = A.balance(USDC, MARGIN).spendable;
const t3 = (await L.now()) + 600;
const c3 = await scheduleTicketCall(L.k, PERP, t3);
await A.openPerp(TD, c3, { long: true, qty: 10_000n, limitUsd: 61_000_000_000n, margin: 200_000_000n });
A = await (await openA()).syncPerps(TD);
const o3 = A.perpOrders.find((o) => o.id === c3)!;
assert.equal(o3.status, "resting");
assert.equal(takeBack(o3.call!, await L.now()), "cancel");
await A.takeBackPerp(TD, o3);
await appendQueued(L.tree);
A = await (await openA()).syncPerps(TD);
assert.equal(A.perpOrders.find((o) => o.id === c3)!.status, "cancelled");
assert.equal(A.balance(USDC, MARGIN).spendable, before, "the cancelled order's margin is back");
await L.warp(t3 - (await L.now()));
await pinDue(L.k); // no orders left: voided

// call 4 needs three orders and gets two (A's open, B's close): voided, and both are taken back
const REG = String(await new Contract(TD, ["function registry() view returns (address)"], L.provider).getFunction("registry")());
const MARKET = new Interface([
  "function setMarket(uint32,tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))",
]);
const needs = (n: number) =>
  L.send(REG, MARKET.encodeFunctionData("setMarket", [PERP, [1, 1, ZeroAddress, L.USDC, ZeroAddress, 0, 1, 100, 60, 300, 100, 0, 0, 10_000_000n, n, true]]));
await needs(3);
let Bx = await (await openB()).syncPerps(TD);
const short = Bx.positions[0]!;
const t4 = (await L.now()) + 600;
const c4 = await scheduleTicketCall(L.k, PERP, t4);
await A.openPerp(TD, c4, { long: false, qty: 10_000n, limitUsd: 59_000_000_000n, margin: 150_000_000n });
await Bx.closePerp(TD, c4, short);
await L.warp(t4 - (await L.now()));
assert.deepEqual(await pinDue(L.k), [c4]);
assert.ok((await L.T.getFunction("calls")(c4)).voided, "two of three orders: voided");
await appendQueued(L.tree);
A = await (await openA()).syncPerps(TD);
Bx = await (await openB()).syncPerps(TD);
assert.equal(Bx.positions.length, 0, "the short is in the close order");
for (const X of [A, Bx]) {
  const o = X.perpOrders.find((x) => x.id === c4)!;
  assert.equal(o.status, "voided");
  assert.equal(takeBack(o.call!, await L.now()), "reclaim");
  await X.takeBackPerp(TD, o);
}
await appendQueued(L.tree);
A = await (await openA()).syncPerps(TD);
Bx = await (await openB()).syncPerps(TD);
assert.equal(A.perpOrders.find((o) => o.id === c4)!.status, "reclaimed");
assert.equal(A.balance(USDC, MARGIN).spendable, before, "the voided open's margin is back");
assert.deepEqual(
  Bx.positions.map((p) => [p.long, p.qty, p.entryPx, p.margin, p.inTree]),
  [[short.long, short.qty, short.entryPx, short.margin, true]],
  "the voided close's short is back, unchanged",
);
await assert.rejects(A.takeBackPerp(TD, A.perpOrders.find((o) => o.id === c4)!), "an order is taken back once");
await needs(1);

// B adds $50 of margin to its short from its $100 note, then takes $30 out: each a ticket_margin proof relayed to
// PositionDesk, and a fresh sync finds the new position and margin note again from the public MarginAdjusted event
const bal0 = Bx.balance(USDC, MARGIN).spendable;
await Bx.adjustPerp(TD, Bx.positions[0]!, true, 50_000_000n);
await appendQueued(L.tree);
Bx = await (await openB()).syncPerps(TD);
assert.deepEqual(Bx.positions.map((p) => [p.qty, p.margin, p.inTree]), [[short.qty, short.margin + 50_000_000n, true]], "the short holds $50 more");
assert.ok(Bx.positions[0]!.bucket > short.bucket, "its liquidation level moved away (a short's rises)");
assert.ok(short.opened, "the short knows the call it opened in");
assert.deepEqual(Bx.positions[0]!.opened, short.opened, "kept through a take-back and a margin change");
assert.equal(Bx.balance(USDC, MARGIN).spendable, bal0 - 50_000_000n, "taken from the margin note, its change kept");
await Bx.adjustPerp(TD, Bx.positions[0]!, false, 30_000_000n);
await appendQueued(L.tree);
Bx = await (await openB()).syncPerps(TD);
assert.equal(Bx.positions.length, 1);
assert.equal(Bx.positions[0]!.margin, short.margin + 20_000_000n, "$30 taken out");
assert.equal(Bx.balance(USDC, MARGIN).spendable, bal0 - 20_000_000n, "the $30 is a margin note again");
await assert.rejects(Bx.adjustPerp(TD, Bx.positions[0]!, false, Bx.positions[0]!.margin - 10_000n), /leverage|grid steps/, "not past the cap");
await assert.rejects(Bx.adjustPerp(TD, Bx.positions[0]!, true, 1_000_000_000n), /margin note/, "not more than a note holds");
const cur = Bx.positions[0]!;
console.log(`perps-account.check: margin ok (B's short: +$50 from a note, -$30 to a note; bucket ${short.bucket} -> ${cur.bucket})`);

// B's short is liquidated (the reference reaches its bucket's edge): the page shows it as liquidated with what is left,
// B claims that (ticket_claim, relayed to PositionDesk) as a margin note, and the position is gone
const liqPx = cur.bucket * STEP;
await L.prices(liqPx);
const BOOKI = new Interface(["function liquidate(uint32 market, bool long, uint128 bucket)"]);
await L.send(await L.book.getAddress(), BOOKI.encodeFunctionData("liquidate", [PERP, false, cur.bucket]));
Bx = await (await openB()).syncPerps(TD);
const dead = Bx.positions[0]!;
assert.ok(dead.liquidated, "the short shows as liquidated");
assert.equal(dead.liquidated.px, liqPx);
const paidNow = (await L.T.getFunction("paid")(PERP)) as bigint[];
assert.equal(
  dead.liquidated.payout,
  ticketValue(false, dead.qty, dead.entryPx, dead.margin, dead.paid0, liqPx, [BigInt(paidNow[0]), BigInt(paidNow[1])]),
  "what is left: its value at the liquidation's price and funding",
);
assert.ok(dead.liquidated.payout > 0n, "something is left above the maintenance margin");
const bBefore = Bx.balance(USDC, MARGIN).spendable;
await Bx.claimPerp(TD, dead);
await appendQueued(L.tree);
Bx = await (await openB()).syncPerps(TD);
assert.equal(Bx.positions.length, 0, "a claimed position is gone");
assert.deepEqual(
  Bx.perpHistory.filter((h) => h.how === "liquidated").map((h) => [h.long, h.qty, h.exitPx, h.margin, h.payout]),
  [[false, dead.qty, liqPx, dead.margin, dead.liquidated.payout]],
  "the liquidation is in the history, with what was claimed",
);
const unit = BigInt((await new Contract(L.POOL, ["function quotes(address) view returns (address feed, uint88 unit, uint32 maxAge)"], L.provider).getFunction("quotes")(L.USDC)).unit);
assert.equal(Bx.balance(USDC, MARGIN).spendable, bBefore + dead.liquidated.payout * unit, "the claim came back as margin");
await assert.rejects(Bx.claimPerp(TD, dead), "a position is claimed once");
await L.prices(REF);
console.log(`perps-account.check: liquidation ok (B's short liquidated at ${liqPx}, ${dead.liquidated.payout} claimed)`);

console.log(`perps-account.check: take-back ok (call ${c3}: cancelled; call ${c4}: voided, an open and a close taken back)`);
console.log(
  `perps-account.check: ok (call ${r1.id}: A long ${pos.qty} at ${pos.entryPx} with ${pos.margin} margin, ${notes[0]} refunded; call ${r2.id}: closed for ${payout}; A's margin ${A.balance(USDC, MARGIN).spendable})`,
);
process.exit(0);

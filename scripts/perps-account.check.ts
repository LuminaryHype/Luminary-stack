// bun scripts/perps-account.check.ts [rpc]: V2 private perps, the user's side against the perps keeper, on the local
// chain (scripts/perps-local.ts: HyperCore simulated on anvil, the margin perp 201 on BTC at $60,000), real proofs
// throughout. Two fresh V2LiveAccounts on PoolV2H deposit margin and trade only through their own methods: A opens a
// 0.05 BTC long ($600), B a 0.02 BTC short ($400) in one call (openPerp: ticket_order, sealed to the keeper's operator
// key); HyperCore fills two thirds of the net, so A gets 0.04 BTC and a $120 margin refund. A's syncPerps finds exactly
// that position and its refund next to its placement change. A then closes at $61,000 (closePerp) and its syncPerps
// finds no position and a $520 payout ($480 margin + $40 gain); balances match.
import assert from "node:assert/strict";
import { KEY_MESSAGE, keysFromSignature } from "../src/shielded/crypto";
import { V2LiveAccount } from "../src/shielded/v2/account";
import { appendQueued } from "../src/shielded/v2/keeper";
import { NOTE_KIND } from "../src/shielded/v2/notes";
import { ticketValue } from "../src/shielded/v2/tickets";
import { PERP, REF, perpsLocal } from "./perps-local";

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
assert.ok(
  A.notes.some((n) => n.kind === MARGIN && n.amount === payout && n.inTree && !n.spent),
  "the payout is a margin note in the tree",
);
assert.equal(A.balance(USDC, MARGIN).spendable, 520_000_000n + payout, "change + refund + payout");
assert.equal(A.perpOrders.length, 2);
await L.prices(REF);

console.log(
  `perps-account.check: ok (call ${r1.id}: A long ${pos.qty} at ${pos.entryPx} with ${pos.margin} margin, ${notes[0]} refunded; call ${r2.id}: closed for ${payout}; A's margin ${A.balance(USDC, MARGIN).spendable})`,
);
process.exit(0);

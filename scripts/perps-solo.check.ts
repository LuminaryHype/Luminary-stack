// bun scripts/perps-solo.check.ts [rpc]: a lone perps order, on the local chain (scripts/perps-local.ts, market 201 with
// minParticipants 1, as mainnet BTC-PERP and ETH-PERP now are), real proofs. Call 1: A's 0.01 BTC long is the only order;
// the desk hedges all of it, so it fills whole at the reference. Call 2: A's second lone long, but HyperCore fills none
// of the hedge (as when it refuses an order under its $10 minimum): the call settles with nothing filled and A's margin
// comes back whole.
import assert from "node:assert/strict";
import { KEY_MESSAGE, keysFromSignature } from "../src/shielded/crypto";
import { V2LiveAccount } from "../src/shielded/v2/account";
import { appendQueued } from "../src/shielded/v2/keeper";
import { NOTE_KIND } from "../src/shielded/v2/notes";
import { PERP, REF, perpsLocal } from "./perps-local";

const L = await perpsLocal(process.argv[2]);
const USDC = BigInt(L.USDC);
const MARGIN = NOTE_KIND.Margin;
const { w, send } = await L.wallet(500_000_000n);
const keys = keysFromSignature(await w.signMessage(KEY_MESSAGE));
const deps = {
  rpcUrl: L.provider._getConnection().url,
  chainId: 31337,
  pool: L.POOL,
  send,
  prove: L.prove,
  operatorViewPub: L.operator.viewPub,
  operatorPqPub: L.operatorPq,
};
const open = () => new V2LiveAccount(keys, w.address, deps).sync();
await (await open()).deposit(USDC, 500_000_000n, MARGIN);
await appendQueued(L.tree);
let A = await open();

const order = { long: true, qty: 10_000n, limitUsd: 61_000_000_000n, margin: 200_000_000n };
const r1 = await L.runCall((id) => A.openPerp(L.TD, id, order), REF);
assert.equal(r1.hedge.net, 10_000n, "the lone order is the whole net");
assert.equal(r1.settled.filledAbs, 10_000n, "hedged whole");
A = await (await open()).syncPerps(L.TD);
assert.deepEqual(
  A.positions.map((p) => [p.market, p.long, p.qty, p.entryPx, p.margin]),
  [[PERP, true, 10_000n, REF, 200_000_000n]],
  "a lone 0.01 BTC long, filled at the reference",
);
assert.equal(A.balance(USDC, MARGIN).spendable, 300_000_000n);

const r2 = await L.runCall((id) => A.openPerp(L.TD, id, order), REF, () => 0n);
assert.equal(r2.settled.filledAbs, 0n, "HyperCore filled none of it");
A = await (await open()).syncPerps(L.TD);
assert.equal(A.positions.length, 1, "no second position");
assert.equal(A.balance(USDC, MARGIN).spendable, 300_000_000n, "the unhedged lone order's margin came back whole");
console.log(`perps-solo.check: ok (call ${r1.id}: lone long filled 0.01 BTC; call ${r2.id}: unhedged, margin back)`);
process.exit(0);

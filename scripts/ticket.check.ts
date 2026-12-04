// bun scripts/ticket.check.ts [rpc]: V2 private perps, stage P5, on the local chain (scripts/perps-local.ts: HyperCore
// simulated on anvil, the margin perp 201 on BTC at $60,000), real proofs throughout. Three accounts deposit margin into
// PoolV2H and place sealed ticket orders built by hand here (real ticket_order proofs, sealed to the operator), and the
// perps keeper (src/shielded/v2/ticketKeeper.ts) runs schedule → pin → hedge → (the check delivers the IOC on
// "HyperCore") → confirm → settle (real ticket_clear_v2 shard proofs, native bb). Then an hour of funding, a second call
// where the long closes at $61,000 (the winner is paid from the buffer CoreDesk refills), and a liquidation of the
// short's bucket at its edge. Asserts the net, the limit, the fills in the tree, the owners' sealed results rebuilding
// their notes, and the cash totals. (scripts/perps-account.check.ts does the same through the account's own methods.)
import assert from "node:assert/strict";
import { Contract, Interface, hexlify, keccak256, randomBytes } from "ethers";
import { KEY_MESSAGE, type ShieldedKeys, keysFromSignature } from "../src/shielded/crypto";
import { DEPTH, blind, hex, nullifier, pathOf, rootOf } from "../src/shielded/protocol";
import { appendQueued } from "../src/shielded/v2/keeper";
import { NOTE_KIND, noteV2 } from "../src/shielded/v2/notes";
import { openAny, pqKeys, sealPQ } from "../src/shielded/v2/pq";
import { V2Account } from "../src/shielded/v2/sdk";
import { type TicketOrder, commitTicketOrder, ticketNote } from "../src/shielded/v2/ticketClear";
import {
  type SealedTicketOrder,
  type TicketResult,
  accrueFunding,
  liquidateDue,
  ticketOutputs,
} from "../src/shielded/v2/ticketKeeper";
import { ticketValue } from "../src/shielded/v2/tickets";
import { PERP, REF, STEP, perpsLocal } from "./perps-local";

const L = await perpsLocal(process.argv[2]);
const { abi, POOL, TD, DESK, USDC, send, operator, operatorPq, k, tree } = L;
const randomField = () => BigInt(hexlify(randomBytes(31)));
const PLACE = new Interface([
  "function placeOrder(uint256,tuple(bytes32 root, bytes32 nullifier, bytes32 change, bytes32 commitment, bool close, bool side, uint128 bucket, uint32 gen, bytes32 aspRoot),bytes,bytes)",
]);
const desk = new Contract(
  TD,
  [
    "function minMargin() view returns (uint128)",
    "function placementContext(uint256,bytes32) view returns (bytes32)",
  ],
  L.provider,
);
const minMargin = BigInt(await desk.getFunction("minMargin")());
/** A placement: the sealed copies, and the proof of `inputs` bound to them and to call `id` (TicketDesk.placementContext). */
const place = async (
  id: number,
  placement: unknown[],
  inputs: Record<string, unknown>,
  sealed: string,
) =>
  PLACE.encodeFunctionData("placeOrder", [
    id,
    placement,
    await L.prove("ticket_order", {
      ...inputs,
      context: BigInt(await desk.getFunction("placementContext")(id, keccak256(sealed))),
    }),
    sealed,
  ]);

// --- three accounts deposit margin into PoolV2H
interface User {
  keys: ShieldedKeys;
  note: { amount: bigint; blinding: bigint; label: bigint; commitment: bigint };
}
const users: User[] = [];
for (const amount of [1_000_000_000n, 500_000_000n, 200_000_000n]) {
  const { w, send: own } = await L.wallet(amount);
  const keys = keysFromSignature(await w.signMessage(KEY_MESSAGE));
  const label = BigInt(
    await new Contract(
      POOL,
      ["function depositLabel(address) view returns (uint256)"],
      L.provider,
    ).getFunction("depositLabel")(w.address),
  );
  const blinding = randomField();
  const commitment = noteV2(
    NOTE_KIND.Margin,
    BigInt(USDC),
    amount,
    0n,
    keys.owner,
    blinding,
    label,
  );
  const proof = await L.prove("deposit_v2", {
    owner: keys.owner,
    blinding,
    commitment,
    kind: NOTE_KIND.Margin,
    asset: BigInt(USDC),
    amount,
    label,
  });
  await own(
    USDC,
    new Interface(["function approve(address,uint256) returns (bool)"]).encodeFunctionData(
      "approve",
      [POOL, amount],
    ),
  );
  await own(
    POOL,
    new Interface([
      "function deposit(uint8,address,uint256,bytes32,bytes) payable",
    ]).encodeFunctionData("deposit", [NOTE_KIND.Margin, USDC, amount, hex(commitment), proof]),
  );
  users.push({ keys, note: { amount, blinding, label, commitment } });
}
await appendQueued(tree);

/** The account's sealed order: its operator copy and its own, as the app seals them (ticketKeeper.ts SealedTicketOrder). */
const sealOrder = async (u: User, o: TicketOrder) => {
  const j: SealedTicketOrder = {
    owner: o.owner.toString(),
    salt: o.salt.toString(),
    label: o.label.toString(),
    close: o.close,
    long: o.long,
    qty: o.qty.toString(),
    limitUsd: o.limitUsd.toString(),
    margin: o.margin.toString(),
    entryPx: o.entryPx.toString(),
    paid0: [o.paid0[0].toString(), o.paid0[1].toString()],
    bucket: o.bucket.toString(),
    gen: o.gen.toString(),
    viewPub: u.keys.viewPub,
  };
  return abi.encode(
    ["bytes[]"],
    [
      [
        await sealPQ(operator.viewPub, operatorPq, JSON.stringify(j)),
        await sealPQ(u.keys.viewPub, pqKeys(u.keys.viewPriv).publicKey, JSON.stringify(j)),
      ],
    ],
  );
};
/** An open (ticket_order): `margin` locked from the account's margin note. */
async function openOrder(u: User, long: boolean, qty: bigint, limitUsd: bigint, margin: bigint) {
  const l = await L.leaves();
  const n = u.note;
  const acct = new V2Account(u.keys.secret, l, [
    {
      kind: "Margin",
      asset: BigInt(USDC),
      amount: n.amount,
      aux: 0n,
      blinding: n.blinding,
      label: n.label,
      leaf: l.indexOf(n.commitment),
    },
  ]);
  const salt = randomField();
  const w = acct.ticketOpen({
    market: BigInt(PERP),
    long,
    qty,
    limitUsd,
    margin,
    salt,
    quoteToken: BigInt(USDC),
    quoteUnit: 1n,
    minMargin,
  });
  const order: TicketOrder = {
    owner: u.keys.owner,
    salt,
    label: n.label,
    close: false,
    long,
    qty,
    limitUsd,
    margin,
    entryPx: 0n,
    paid0: [0n, 0n],
    bucket: 0n,
    gen: 0n,
  };
  assert.equal(commitTicketOrder(order, BigInt(PERP)), w.commitment);
  const placement = [
    hex(w.inputs.root as bigint),
    hex(w.spent),
    hex(w.change),
    hex(w.commitment),
    false,
    false,
    0n,
    0,
    hex(0n),
  ];
  return {
    u,
    order,
    data: async (id: number) => place(id, placement, w.inputs, await sealOrder(u, order)),
  };
}
const placeAll = (placed: { data: (id: number) => Promise<string> }[]) => async (id: number) => {
  for (const p of placed) await send(TD, await p.data(id)); // the relayer places them
};
const [A, B, C] = users as [User, User, User];
const orders1 = [
  await openOrder(A, true, 50_000n, 61_000_000_000n, 600_000_000n), // long 0.05 BTC, $600 (5x)
  await openOrder(B, false, 20_000n, 59_000_000_000n, 400_000_000n), // short 0.02 BTC, $400 (3x)
  await openOrder(C, true, 10_000n, 59_000_000_000n, 100_000_000n), // long 0.01 BTC up to $59,000: the reference misses it
];

const pre = await Promise.all([L.balance(POOL), L.balance(TD)]);
const r1 = await L.runCall(placeAll(orders1), REF);
const slip = BigInt(await L.desk.getFunction("slippageBps")());
assert.equal(
  r1.hedge.net,
  30_000n,
  "B − S: 0.05 long against 0.02 short (the missed long counts nothing)",
);
assert.ok(
  r1.hedge.limitPx > REF && r1.hedge.limitPx <= (REF * (10_000n + slip)) / 10_000n,
  "a buy limit inside CoreDesk's slippage",
);
assert.equal(r1.settled.filledAbs, 30_000n);
assert.equal(r1.settled.p, REF);
assert.deepEqual(
  [r1.settled.payouts, r1.settled.released],
  [0n, 0n],
  "opens pay nothing out and free nothing",
);
assert.deepEqual(await Promise.all([L.balance(POOL), L.balance(TD)]), pre, "no cash moved");
assert.equal(
  BigInt(await L.desk.getFunction("expectedSzi")(0)),
  L.szi(),
  "CoreDesk's confirmed position is HyperCore's",
);
// each owner opens its slot's result and rebuilds its notes
const call1 = { market: BigInt(PERP), quoteToken: BigInt(USDC), quoteUnit: 1n };
const results = new Map<User, TicketResult>();
for (const p of orders1) {
  const slot = r1.list.indexOf(commitTicketOrder(p.order, BigInt(PERP)));
  const res = JSON.parse(
    (await openAny(r1.perSlot[slot]!, { viewPriv: p.u.keys.viewPriv }))!,
  ) as TicketResult;
  const back = ticketOutputs(p.order, call1, res);
  assert.equal(back.fill, r1.settled.outputs[slot]!.fill);
  assert.equal(back.residual, r1.settled.outputs[slot]!.residual);
  results.set(p.u, res);
}
assert.equal(
  results.get(C)!.q,
  "0",
  "the long the reference missed did not fill: its margin came back whole",
);

// --- an hour of funding: 100 ppm at $60,000, longs pay $6 per BTC
await L.warp(3_601);
const paidBefore = ((await L.T.getFunction("paid")(PERP)) as bigint[]).map(BigInt);
assert.deepEqual(await accrueFunding(k), [{ market: PERP, rate: 100n }]);
const paid = ((await L.T.getFunction("paid")(PERP)) as bigint[]).map(BigInt);
assert.equal(paid[0]! - paidBefore[0]!, 6_000_000n);

// --- call 2: BTC at $61,000, A closes its long (a TicketOrder close of its ticket note)
await L.prices(61_000_000_000n);
const a = results.get(A)!;
const ticket = {
  long: true,
  qty: BigInt(a.q),
  entryPx: BigInt(a.p),
  margin: 600_000_000n,
  paid0: [BigInt(a.paid[0]), BigInt(a.paid[1])] as [bigint, bigint],
  bucket: BigInt(a.bucket),
  gen: BigInt(a.gen),
};
const aSalt = orders1[0]!.order.salt;
const aNote = ticketNote(
  BigInt(PERP),
  true,
  ticket.qty,
  ticket.entryPx,
  ticket.margin,
  ticket.paid0,
  ticket.bucket,
  ticket.gen,
  A.keys.owner,
  blind(aSalt, 0n),
  A.note.label,
);
const close: TicketOrder = {
  owner: A.keys.owner,
  salt: randomField(),
  label: A.note.label,
  close: true,
  ...ticket,
  limitUsd: 0n,
};
const closePlaced = {
  data: async (id: number) => {
    const l = await L.leaves();
    const leaf = l.indexOf(aNote);
    assert.ok(leaf >= 0, "A's ticket is in the tree");
    const commitment = commitTicketOrder(close, BigInt(PERP));
    const inputs = {
      secret: A.keys.secret,
      label: close.label,
      blinding: blind(aSalt, 0n),
      leaf_index: BigInt(leaf),
      path: pathOf(l, leaf),
      note_amount: 0n,
      change_blinding: 0n,
      long: true,
      qty: close.qty,
      limit_usd: 0n,
      margin: close.margin,
      entry_px: close.entryPx,
      paid0: close.paid0,
      salt: close.salt,
      asp_index: 0n,
      asp_path: Array<bigint>(DEPTH).fill(0n),
      root: rootOf(l),
      spent: nullifier(A.keys.secret, aNote, BigInt(leaf)),
      change: 0n,
      commitment,
      market: BigInt(PERP),
      quote_token: BigInt(USDC),
      quote_unit: 1n,
      close: true,
      side: true,
      bucket: close.bucket,
      gen: close.gen,
      asp_root: 0n,
      min_margin: minMargin,
    };
    const placement = [
      hex(rootOf(l)),
      hex(inputs.spent),
      hex(0n),
      hex(commitment),
      true,
      true,
      close.bucket,
      Number(close.gen),
      hex(0n),
    ];
    return place(id, placement, inputs, await sealOrder(A, close));
  },
};
await L.pay(DESK, 100_000_000n); // the hedge's gains, back on HyperEVM
const pre2 = await Promise.all([L.balance(POOL), L.balance(TD), L.balance(DESK)]);
const r2 = await L.runCall(placeAll([closePlaced]), 61_000_000_000n);
assert.equal(r2.hedge.net, -50_000n, "the close sells the whole ticket");
assert.ok(
  r2.hedge.limitPx < 61_000_000_000n &&
    r2.hedge.limitPx >= (61_000_000_000n * (10_000n - slip)) / 10_000n,
  "a sell limit inside CoreDesk's slippage",
);
const payout = ticketValue(
  true,
  ticket.qty,
  ticket.entryPx,
  ticket.margin,
  ticket.paid0,
  61_000_000_000n,
  [paid[0]!, paid[1]!],
);
assert.equal(payout, 650_000_000n - 300_000n, "$600 margin + $50 gain − $0.30 funding");
assert.deepEqual(
  [r2.settled.payouts, r2.settled.released],
  [payout, ticket.margin],
  "the cash totals",
);
const need = payout - ticket.margin;
const post2 = await Promise.all([L.balance(POOL), L.balance(TD), L.balance(DESK)]);
assert.equal(
  post2[0] - pre2[0],
  need,
  "the pool gained exactly what the winner was paid beyond the freed margin",
);
assert.equal(post2[1], pre2[1] > need ? pre2[1] - need : 0n, "from TicketDesk's buffer");
assert.equal(pre2[2] - post2[2], pre2[1] > need ? 0n : need - pre2[1], "which CoreDesk refilled");
const aRes = JSON.parse(
  (await openAny(r2.perSlot[r2.list.indexOf(commitTicketOrder(close, BigInt(PERP)))]!, {
    viewPriv: A.keys.viewPriv,
  }))!,
) as TicketResult;
const aBack = ticketOutputs(close, call1, aRes);
assert.equal(
  aBack.fill,
  noteV2(
    NOTE_KIND.Margin,
    BigInt(USDC),
    payout,
    0n,
    A.keys.owner,
    blind(close.salt, 0n),
    close.label,
  ),
);
assert.ok(
  r2.leaves.includes(aBack.fill) && aBack.residual === 0n,
  "A's payout note is in the tree, nothing of the ticket remains",
);

// --- B's short is liquidated the moment the reference reaches its bucket's edge
const b = results.get(B)!;
const edge = BigInt(b.bucket) * STEP;
await L.prices(edge - STEP);
assert.ok(
  !(await liquidateDue(k)).some((x) => !x.long && x.bucket === BigInt(b.bucket)),
  "not before the edge",
);
await L.prices(edge);
const liquidated = await liquidateDue(k);
assert.ok(
  liquidated.some((x) => x.market === PERP && !x.long && x.bucket === BigInt(b.bucket)),
  "B's bucket",
);
assert.equal(
  BigInt(await L.book.getFunction("generation")(PERP, false, b.bucket)),
  BigInt(b.gen) + 1n,
);
await L.prices(REF);

console.log(
  `ticket.check: ok (call ${r1.id}: 3 sealed orders, net +${r1.hedge.net} hedged at ≤ ${r1.hedge.limitPx}, filled, settled with real proofs; call ${r2.id}: close paid ${payout} against ${ticket.margin} freed, buffer refilled by CoreDesk; bucket ${b.bucket} liquidated at ${edge})`,
);
process.exit(0);

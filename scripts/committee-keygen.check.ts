// bun scripts/committee-keygen.check.ts: three members run the ceremony on their own; they agree on one committee, each
// learns only its own share (the files passed around never reveal one), and any two of them open an order sealed to
// the group key while one alone cannot.
import assert from "node:assert/strict";
import { openWithPartials, partialOf, verifyPartial } from "../src/shielded/committee";
import { open, seal } from "../src/shielded/crypto";
import { dealSealed, finish, init, roster } from "./committee-keygen";

const members = [1, 2, 3];
const rounds1 = members.map((m) => init(m, 2, members));
const transports = rounds1.map((r) => r.transport);
const { fingerprint: checked } = roster({ members }, transports);
const dealings = await Promise.all(rounds1.map((r) => dealSealed(r.state, transports, checked)));

// the public files hold no share in the clear
const publicFiles = JSON.stringify({ transports, dealings });
const results = await Promise.all(rounds1.map((r) => finish(r.state, transports, dealings, checked)));
for (const r of results) assert.ok(!publicFiles.includes(r.keyShare.slice(2)), "a key share never appears in what members exchange");
assert.equal(new Set(results.map((r) => r.fingerprint)).size, 1, "every member derives the same committee");
const committee = results[0]!.committee;
assert.equal(new Set(results.map((r) => r.keyShare)).size, 3, "each member a different share");

// a member cannot open another member's sealed share
assert.equal(await open(rounds1[0]!.state.transportKey, dealings[1]!.sealedShares[2]!), null);

// an order sealed to the group key: any two members open it, one alone does not
const sealed = await seal(committee.groupKey, "an order");
const partials = results.map((r, i) => partialOf(members[i]!, r.keyShare, sealed));
partials.forEach((p) => assert.ok(verifyPartial(committee, sealed, p)));
assert.equal(await openWithPartials(committee, sealed, [partials[0]!, partials[2]!]), "an order");
assert.equal(await openWithPartials(committee, sealed, [partials[1]!, partials[2]!]), "an order");
await assert.rejects(async () => {
  const one = await openWithPartials(committee, sealed, [partials[0]!]);
  if (one === null) throw new Error("one is not enough");
});

// a tampered dealing is caught by its receivers
const bad = structuredClone(dealings);
bad[0]!.commitments[1] = dealings[1]!.commitments[1]!;
await assert.rejects(finish(rounds1[1]!.state, transports, bad, checked), /not signed by member 1/);
// a relay that replaces whole dealings with its own (it would know every share) is refused: it cannot sign as a member
const fake = init(1, 2, members).state;
const forgedDealing = await dealSealed({ ...fake, transportKey: fake.transportKey }, transports.map((t) => (t.member === 1 ? init(1, 2, members).transport : t)), checked).catch(() => null);
assert.equal(forgedDealing, null, "a stranger cannot even deal against the checked roster");
const resigned = { ...dealings[0]!, commitments: dealings[1]!.commitments, sig: dealings[1]!.sig };
await assert.rejects(finish(rounds1[1]!.state, transports, [resigned, dealings[1]!, dealings[2]!], checked), /not signed by member 1/);

// a relay that swaps in its own transport key is caught before anything is dealt
const mallory = init(2, 2, members).transport;
const swapped = transports.map((t) => (t.member === 2 ? mallory : t));
await assert.rejects(dealSealed(rounds1[0]!.state, swapped, checked), /not the roster the members checked/);
// and so is a member whose own key was replaced, even with a matching roster
const { fingerprint: forged } = roster({ members }, swapped);
await assert.rejects(dealSealed(rounds1[1]!.state, swapped, forged), /not its own/);
assert.throws(() => roster({ members }, [...transports, transports[0]!]), /duplicate/);
// a dealing made for another roster is refused at finish
await assert.rejects(finish(rounds1[2]!.state, transports, dealings.map((d, i) => (i === 0 ? { ...d, roster: forged } : d)), checked), /another roster/);
await assert.rejects(finish(rounds1[2]!.state, swapped, dealings, checked), /not the roster the members checked/);
console.log(`committee-keygen.check: 3 members, 2 of 3, one committee (${committee.groupKey.slice(0, 12)}…); shares stay with their members`);

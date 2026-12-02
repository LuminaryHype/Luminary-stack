// bun scripts/committee-keygen.check.ts: three members run the ceremony on their own; they agree on one committee, each
// learns only its own share (the files passed around never reveal one), and any two of them open an order sealed to
// the group key while one alone cannot.
import assert from "node:assert/strict";
import { openWithPartials, partialOf, verifyPartial } from "../src/shielded/committee";
import { open, seal } from "../src/shielded/crypto";
import { dealSealed, finish, init } from "./committee-keygen";

const members = [1, 2, 3];
const rounds1 = members.map((m) => init(m, 2, members));
const transports = rounds1.map((r) => r.transport);
const dealings = await Promise.all(rounds1.map((r) => dealSealed(r.state, transports)));

// the public files hold no share in the clear
const publicFiles = JSON.stringify({ transports, dealings });
const results = await Promise.all(rounds1.map((r) => finish(r.state, dealings)));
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
await assert.rejects(finish(rounds1[1]!.state, bad), /does not match its commitments/);
console.log(`committee-keygen.check: 3 members, 2 of 3, one committee (${committee.groupKey.slice(0, 12)}…); shares stay with their members`);

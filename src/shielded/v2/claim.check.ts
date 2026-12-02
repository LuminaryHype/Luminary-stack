// bun src/shielded/v2/claim.check.ts: claim links. A link round-trips through its URL with the key only in the
// fragment; a broken link is refused; claiming into a balance and to a wallet address both satisfy transact_v2 (the
// witness runs through the compiled circuit) and spend the same note (one claim only); the claimed note is the
// claimer's and differs from the link's; a link note at the wrong leaf is refused.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CompiledCircuit, InputMap } from "@noir-lang/noir_js";
import { Noir } from "@noir-lang/noir_js";
import { ownerPub, ready } from "../protocol";
import { type ClaimLink, claimWitness, fromLink, linkNote, linkSecret, toLink } from "./claim";

await ready();
const l: ClaimLink = { v: 1, chainId: 31337, pool: "0x5f3f1dBD7B74C6B46e8c44f98792A1dAf8d69154", asset: 0x7e8n, amount: 20_000_000n, label: 123n, secret: linkSecret() };
const url = toLink("https://useluminaries.com/v2?x=1", l);
const [beforeHash, fragment] = url.split("#");
assert.ok(!beforeHash!.includes(l.secret.toString(16)), "the key is only after #, never sent to a server");
assert.match(fragment!, /^claim=/);
assert.deepEqual(fromLink(url), l, "round trip");
assert.throws(() => fromLink("https://useluminaries.com/v2"), /not a claim link/);
assert.throws(() => fromLink(url.slice(0, -6) + "AAAAAA"));

const leaves = [111n, linkNote(l), 222n];
const circuit = JSON.parse(readFileSync("circuits_v2/target/transact_v2.json", "utf8")) as CompiledCircuit;
const toInput = (v: unknown): unknown => (typeof v === "bigint" ? "0x" + v.toString(16) : Array.isArray(v) ? v.map(toInput) : v);
const run = (inputs: Record<string, unknown>) => new Noir(circuit).execute(Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, toInput(v)])) as InputMap);

const me = ownerPub(4242n);
const intoBalance = claimWitness(l, leaves, 1, { owner: me });
await run(intoBalance.inputs);
assert.equal(intoBalance.released, 0n);
assert.notEqual(intoBalance.claimed, linkNote(l), "a new note, the claimer's");
const toWallet = claimWitness(l, leaves, 1, { address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" });
await run(toWallet.inputs);
assert.equal(toWallet.released, l.amount);
assert.equal(intoBalance.spent[0], toWallet.spent[0], "both spend the link's note: only one claim can land");
assert.throws(() => claimWitness(l, leaves, 0, { owner: me }), /not at that leaf/);
console.log("claim.check (v2): ok (key only in the fragment; into a balance and to a wallet both satisfy transact_v2; one claim only)");
process.exit(0);

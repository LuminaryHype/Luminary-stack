// bun src/shielded/v2/notes.check.ts: the TypeScript V2 note hash equals the circuit's (circuits_v2/notes NOTE2_FIXTURE)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hex, note, ready } from "../protocol";
import { NOTE_KIND, noteV2, orderV2 } from "./notes";

await ready();
const v = noteV2(NOTE_KIND.Margin, 11n, 1000n, 0n, 7n, 13n, 17n);
const fixture = readFileSync(new URL("../../../circuits_v2/notes/src/lib.nr", import.meta.url), "utf8").match(/NOTE2_FIXTURE: Field = (0x[0-9a-f]+|0);/)![1]!;
if (process.argv.includes("--print")) console.log(hex(v));
assert.equal(hex(v), fixture, "update NOTE2_FIXTURE in circuits_v2/notes/src/lib.nr with the --print value");
assert.notEqual(v, note(7n, 11n, 1000n, 13n, 17n), "a V2 note is never a V1 note");
assert.notEqual(v, noteV2(NOTE_KIND.Asset, 11n, 1000n, 0n, 7n, 13n, 17n), "the kind is in the hash");
const o = orderV2(NOTE_KIND.Asset, 7n, 11n, true, 3n, true, 5n, false, 0n, 9n, 13n, 17n);
const ofix = readFileSync(new URL("../../../circuits_v2/notes/src/lib.nr", import.meta.url), "utf8").match(/ORDER2_FIXTURE: Field = (0x[0-9a-f]+|0);/)![1]!;
if (process.argv.includes("--print")) console.log("order", hex(o));
assert.equal(hex(o), ofix, "update ORDER2_FIXTURE in circuits_v2/notes/src/lib.nr with the --print value");
console.log("notes.check (v2): ok");

// bun src/components/csv.check.ts: statement cells never run as spreadsheet formulas
import assert from "node:assert/strict";
import { csvCell } from "./disclosure";

assert.equal(csvCell("=HYPERLINK(\"x\")"), `"'=HYPERLINK(""x"")"`);
for (const lead of ["+", "-", "@", "\t", "\r"]) assert.ok(csvCell(lead + "1").startsWith(`"'`), JSON.stringify(lead));
assert.equal(csvCell("Deposit"), `"Deposit"`);
assert.equal(csvCell(null), `""`);
assert.equal(csvCell('a"b'), `"a""b"`);
console.log("csv.check: ok");

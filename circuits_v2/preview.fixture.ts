// bun circuits_v2/preview.fixture.ts
// Bundles the settled V2 test calls (contracts/test/v2/fixtures: proofs as hex, each shard's public inputs, the settle
// data) and the five settling circuits' verification keys into src/shielded/v2/preview-fixtures.json, which the local
// /v2 preview imports (the dev server does not serve those extensionless binaries). Private, like all V2 code.
import { readFileSync, writeFileSync } from "node:fs";
import { ready } from "../src/shielded/protocol";
import { fixtureOrders, replayOf } from "../src/shielded/v2/replay";

const FX = "contracts/test/v2/fixtures/";
const hexOf = (path: string) => "0x" + readFileSync(path).toString("hex");
const words = (path: string) => {
  const raw = readFileSync(path);
  return Array.from({ length: raw.length / 32 }, (_, i) => "0x" + raw.subarray(i * 32, i * 32 + 32).toString("hex"));
};
const CALLS = { call: 2, call256: 4, square: 2, outcome: 2, ticket: 2 } as const;
const out: Record<string, unknown> = { keys: {}, calls: {} };
for (const c of ["auction_clear_v2", "spot_clear_h", "ticket_clear_v2", "square_clear", "outcome_cross", "funds_floor", "statement_v2"]) (out.keys as Record<string, string>)[c] = hexOf(`circuits_v2/target/${c}/vk`);
for (const [f, n] of Object.entries(CALLS)) {
  (out.calls as Record<string, unknown>)[f] = {
    settle: JSON.parse(readFileSync(`${FX}${f}.json`, "utf8")),
    proofs: Array.from({ length: n }, (_, k) => hexOf(`${FX}${f}_s${k}/proof`)),
    inputs: Array.from({ length: n }, (_, k) => words(`${FX}${f}_s${k}/public_inputs`)),
  };
}
// the call replays (the reference engine is server code the preview cannot import), for the same two spot calls
await ready();
out.replay = { call: replayOf(fixtureOrders(70)), call256: replayOf(fixtureOrders(256)) };
writeFileSync("src/shielded/v2/preview-fixtures.json", JSON.stringify(out));
console.log("preview.fixture: wrote src/shielded/v2/preview-fixtures.json");

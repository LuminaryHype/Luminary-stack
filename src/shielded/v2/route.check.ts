// bun src/shielded/v2/route.check.ts: Layered Swap planning, keys, splitting, the sealed record and the set-size warning.
import assert from "node:assert/strict";
import { SigningKey, Wallet } from "ethers";
import { ready } from "../protocol";
import { type Trace, DAY, MICRO, hopKey, hopOwner, hopSecret, openRoute, planRoute, schedule, sealRoute, setSizeWarning, setSizes, splitStandard } from "./route";

await ready();
const pairs = { E: ["UETH/USDC", "UBTC/USDC", "WHYPE/USDC"], H: ["HYPE/USDC", "BTC/USDC"] };

// the three-layer route: a spot call on E into USDC, the lane, HyperCore on H
const layered = planRoute({ pool: "E", asset: "UETH" }, { pool: "H", asset: "HYPE" }, pairs);
assert.deepEqual(layered, [
  { kind: "spot", pool: "E", from: "UETH", to: "USDC" },
  { kind: "lane", from: "E", to: "H" },
  { kind: "core", pool: "H", from: "USDC", to: "HYPE" },
]);
const viaQuote = planRoute({ pool: "E", asset: "USDC" }, { pool: "H", asset: "HYPE" }, pairs);
assert.deepEqual(viaQuote, [{ kind: "lane", from: "E", to: "H" }, { kind: "core", pool: "H", from: "USDC", to: "HYPE" }]);
const full = planRoute({ pool: "E", asset: "UETH" }, { pool: "H", asset: "USDC" }, pairs);
assert.deepEqual(full, [{ kind: "spot", pool: "E", from: "UETH", to: "USDC" }, { kind: "lane", from: "E", to: "H" }]);
const back = planRoute({ pool: "H", asset: "HYPE" }, { pool: "E", asset: "UETH" }, pairs);
assert.deepEqual(back.map((h) => h.kind), ["core", "lane", "spot"], "the reverse: HyperCore into USDC, cross, a call on E");
assert.deepEqual(planRoute({ pool: "E", asset: "USDC" }, { pool: "E", asset: "USDC" }, pairs), [], "nothing to do");
assert.deepEqual(planRoute({ pool: "E", asset: "UETH" }, { pool: "E", asset: "USDC" }, pairs), [{ kind: "spot", pool: "E", from: "UETH", to: "USDC" }]);
assert.throws(() => planRoute({ pool: "E", asset: "XYZ" }, { pool: "H", asset: "HYPE" }, pairs), /cannot reach a lane asset/);

// hop keys: fresh per hop and per route, deterministic, from the spending secret
const secret = 123456789n;
const owners = [0, 1, 2].map((h) => hopOwner(secret, 7n, h));
assert.equal(new Set(owners.map(String)).size, 3);
assert.equal(hopOwner(secret, 7n, 1), owners[1]);
assert.notEqual(hopSecret(secret, 8n, 1), hopSecret(secret, 7n, 1));

// standard sizes and the schedule
const pieces = splitStandard(12_345_678_901n); // $12,345.678901
assert.deepEqual(pieces, [10_000n * MICRO, 1_000n * MICRO, 1_000n * MICRO, 100n * MICRO, 100n * MICRO, 100n * MICRO, 45_678_901n]);
assert.equal(pieces.reduce((a, b) => a + b, 0n), 12_345_678_901n);
const calls = schedule(pieces, 3);
assert.equal(calls.length, 3);
assert.ok(Math.max(...calls.map((c) => c.length)) - Math.min(...calls.map((c) => c.length)) <= 1);
assert.equal(calls.flat().reduce((a, b) => a + b, 0n), 12_345_678_901n);
assert.deepEqual(splitStandard(50n * MICRO), [50n * MICRO], "under the smallest size: one remainder");
assert.equal(splitStandard(1_000_000n * MICRO, 4).length, 5, "a cap on pieces leaves one larger remainder");

// the sealed record: the viewing key opens it, another key does not
const view = Wallet.createRandom();
const pub = new SigningKey(view.privateKey).compressedPublicKey;
const record = { routeId: "7", createdAt: 1_790_000_000, hops: full, amount: "12345678901", pieces: calls.map((c) => c.map(String)) };
const sealed = await sealRoute(pub, record);
assert.deepEqual(await openRoute(view.privateKey, sealed), record);
assert.equal(await openRoute(Wallet.createRandom().privateKey, sealed), null);

// set sizes and the warning
const now = 1_790_000_000;
const traces: Trace[] = [];
for (let i = 0; i < 25; i++) traces.push({ hop: "lane:E>H", at: now - i * 600, id: `lane-${i}` });
traces.push({ hop: "lane:E>H", at: now - 600, id: "lane-1" }); // the same note twice counts once
for (let i = 0; i < 4; i++) traces.push({ hop: "core:H:HYPE/USDC", at: now - i * 60, id: `c-${i}` });
traces.push({ hop: "core:H:HYPE/USDC", at: now - DAY - 1, id: "old" }); // outside 24 h
const CHAIN = { fromChainLogs: true, complete: true };
const sizes = setSizes(viaQuote, traces, now, CHAIN);
assert.deepEqual(sizes, [
  { hop: "lane:E>H", size: 25, warn: false },
  { hop: "core:H:HYPE/USDC", size: 4, warn: true },
]);
const warning = setSizeWarning(sizes)!;
assert.ok(warning.includes("core:H:HYPE/USDC (4)") && !/untraceable|anonymous/i.test(warning));
assert.equal(setSizeWarning(setSizes([viaQuote[0]!], traces, now, CHAIN)), null);
// fail closed: a feed that is not the client's own complete reading of chain logs warns on every hop
assert.ok(setSizes([viaQuote[0]!], traces, now, { fromChainLogs: false, complete: true }).every((x) => x.warn), "a server's summary");
assert.ok(setSizes([viaQuote[0]!], traces, now, { fromChainLogs: true, complete: false }).every((x) => x.warn), "a partial read");
assert.equal(hopKey({ kind: "spot", pool: "E", from: "USDC", to: "UETH" }), hopKey({ kind: "spot", pool: "E", from: "UETH", to: "USDC" }));
console.log("route.check (v2): routes, hop keys, standard sizes, schedule, sealed record and set-size warnings ok");

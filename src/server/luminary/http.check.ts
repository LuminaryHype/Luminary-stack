// bun src/server/luminary/http.check.ts: the per-client request limit
import assert from "node:assert/strict";
import { limit, readJson } from "./http";

const req = (ip: string, size = 10) => new Request("http://x/api", { method: "POST", headers: { "x-real-ip": ip, "content-length": String(size) } });
for (let i = 0; i < 3; i++) assert.equal(limit(req("1.1.1.1"), "t", 3), null, `request ${i + 1} passes`);
assert.equal(limit(req("1.1.1.1"), "t", 3)?.status, 429, "the 4th in a minute is refused");
assert.equal(limit(req("2.2.2.2"), "t", 3), null, "another client is unaffected");
assert.equal(limit(req("1.1.1.1"), "other", 3), null, "limits are per route");
assert.equal(limit(req("3.3.3.3", 70_000), "t", 3)?.status, 413, "bodies over 64 KB are refused");
assert.equal(limit(req("4.4.4.4"), "w", 1, 1), null);
await new Promise((r) => setTimeout(r, 5));
assert.equal(limit(req("4.4.4.4"), "w", 1, 1), null, "the window slides");
console.log("http.check: ok");
// a caller-set forwarding header is not an identity: without x-real-ip every request shares one bucket
const spoof = (xff: string) => new Request("http://x/api", { method: "POST", headers: { "x-forwarded-for": xff } });
assert.equal(limit(spoof("9.9.9.1"), "s", 2), null);
assert.equal(limit(spoof("9.9.9.2"), "s", 2), null);
assert.equal(limit(spoof("9.9.9.3"), "s", 2)?.status, 429, "rotating x-forwarded-for does not escape the limit");
// the body cap holds on the bytes read, whatever content-length claims
const big = new Request("http://x/api", { method: "POST", body: "x".repeat(70_000) });
await assert.rejects(readJson(big), /too large/);
assert.deepEqual(await readJson(new Request("http://x/api", { method: "POST", body: '{"a":1}' })), { a: 1 });
console.log("http.check (identity, body): ok");

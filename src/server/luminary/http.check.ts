// bun src/server/luminary/http.check.ts: the per-client request limit
import assert from "node:assert/strict";
import { limit } from "./http";

const req = (ip: string, size = 10) => new Request("http://x/api", { method: "POST", headers: { "x-forwarded-for": `${ip}, 10.0.0.1`, "content-length": String(size) } });
for (let i = 0; i < 3; i++) assert.equal(limit(req("1.1.1.1"), "t", 3), null, `request ${i + 1} passes`);
assert.equal(limit(req("1.1.1.1"), "t", 3)?.status, 429, "the 4th in a minute is refused");
assert.equal(limit(req("2.2.2.2"), "t", 3), null, "another client is unaffected");
assert.equal(limit(req("1.1.1.1"), "other", 3), null, "limits are per route");
assert.equal(limit(req("3.3.3.3", 70_000), "t", 3)?.status, 413, "bodies over 64 KB are refused");
assert.equal(limit(req("4.4.4.4"), "w", 1, 1), null);
await new Promise((r) => setTimeout(r, 5));
assert.equal(limit(req("4.4.4.4"), "w", 1, 1), null, "the window slides");
console.log("http.check: ok");

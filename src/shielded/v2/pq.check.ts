// bun src/shielded/v2/pq.check.ts: post-quantum sealing round trips. A hybrid payload opens only with both the viewing key
// and the ML-KEM secret; a result payload only with its 32-byte key; a classical payload still opens; tampering, a wrong
// key or a missing secret gives null; keys derive the same from the same viewing key.
import assert from "node:assert/strict";
import { SigningKey, hexlify, randomBytes } from "ethers";
import { seal } from "../crypto";
import { openAny, pqKeys, resultKey, sealPQ, sealSym } from "./pq";

const viewPriv = hexlify(randomBytes(32));
const viewPub = new SigningKey(viewPriv).compressedPublicKey;
const pq = pqKeys(viewPriv);
assert.equal(pqKeys(viewPriv).publicKey, pq.publicKey, "deterministic from the viewing key");
assert.equal((pq.publicKey.length - 2) / 2, 1184, "ML-KEM-768 public key");
const other = pqKeys(hexlify(randomBytes(32)));
const msg = JSON.stringify({ buy: true, qty: "500000", limitUsd: "66000000", salt: "123" });

const h = await sealPQ(viewPub, pq.publicKey, msg);
assert.equal(h.slice(0, 4), "0x51");
assert.equal(await openAny(h, { viewPriv, pqSecret: pq.secretKey }), msg, "hybrid opens with both secrets");
assert.equal(await openAny(h, { viewPriv }), null, "not without the ML-KEM secret");
assert.equal(await openAny(h, { viewPriv, pqSecret: other.secretKey }), null, "not with another ML-KEM secret");
assert.equal(await openAny(h, { viewPriv: hexlify(randomBytes(32)), pqSecret: pq.secretKey }), null, "not with another viewing key");
const tampered = h.slice(0, -2) + (h.endsWith("00") ? "01" : "00");
assert.equal(await openAny(tampered, { viewPriv, pqSecret: pq.secretKey }), null, "tampering is caught");

const k = resultKey();
const s = await sealSym(k, msg);
assert.equal(s.slice(0, 4), "0x53");
assert.equal(await openAny(s, { viewPriv, key32: k }), msg, "a result opens with its order's key");
assert.equal(await openAny(s, { viewPriv, key32: resultKey() }), null, "not with another key");
assert.equal(await openAny(s, { viewPriv }), null, "not without one");

const c = await seal(viewPub, msg);
assert.equal(await openAny(c, { viewPriv, pqSecret: pq.secretKey }), msg, "payloads sealed before this still open");
assert.equal((h.length - 2) / 2, 1 + 33 + 1088 + 12 + 512 + 16, "hybrid size: 1,662 bytes for a short payload");
assert.equal((s.length - 2) / 2, 1 + 12 + 512 + 16, "result size: 541 bytes");
console.log(`pq.check: ok (hybrid ${(h.length - 2) / 2} B, result ${(s.length - 2) / 2} B, classical ${(c.length - 2) / 2} B)`);

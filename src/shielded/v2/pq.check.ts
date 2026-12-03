// bun src/shielded/v2/pq.check.ts: post-quantum sealing round trips. A hybrid payload opens only with both the viewing key
// and the ML-KEM secret; a result payload only with its 32-byte key; a classical payload still opens; tampering, a wrong
// key or a missing secret gives null; keys derive the same from the same viewing key.
import assert from "node:assert/strict";
import { SigningKey, hexlify, randomBytes } from "ethers";
import { keysFromSignature, parseShieldedAddress, seal, shieldedAddress } from "../crypto";
import { ready } from "../protocol";
import { checkPqKey, openAny, parseAnyAddress, pqAddress, pqFingerprint, pqKeys, resultKey, sealPQ, sealSym } from "./pq";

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
// post-quantum addresses: the owner, the viewing key and the ML-KEM key's fingerprint; classical ones still parse
await ready();
const acct = keysFromSignature(hexlify(randomBytes(65)));
const acctPq = pqKeys(acct.viewPriv).publicKey;
const addr = pqAddress(acct, acctPq);
const parsed = parseAnyAddress(addr)!;
assert.ok(parsed && parsed.owner === acct.owner && parsed.viewPub === acct.viewPub && parsed.pqHash === pqFingerprint(acctPq), "round trip");
assert.equal(parseShieldedAddress(addr), null, "V1 does not take a post-quantum address for a classical one");
const old = parseAnyAddress(shieldedAddress(acct))!;
assert.ok(old.owner === acct.owner && old.pqHash === undefined, "a classical address still parses, without a fingerprint");
const typo = addr.slice(0, 40) + (addr[40] === "2" ? "3" : "2") + addr.slice(41);
assert.equal(parseAnyAddress(typo), null, "a typo fails the checksum");
assert.equal(checkPqKey(acctPq, parsed.pqHash), acctPq, "the published key matches its fingerprint");
assert.equal(checkPqKey(other.publicKey, parsed.pqHash), null, "a swapped key is refused");
assert.equal(checkPqKey("0x" + "ff".repeat(1184)), null, "a key outside ML-KEM's modulus is refused");
console.log(`pq.check: ok (address ${addr.length} chars, classical ${shieldedAddress(acct).length}); `);
console.log(`pq.check: ok (hybrid ${(h.length - 2) / 2} B, result ${(s.length - 2) / 2} B, classical ${(c.length - 2) / 2} B)`);

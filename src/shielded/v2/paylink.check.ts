// bun src/shielded/v2/paylink.check.ts: payment links and requests round-trip; a bad address gives null; a bad
// amount is dropped, never guessed; a note is trimmed and capped; plain address links (the old form) still parse.
import assert from "node:assert/strict";
import { SigningKey, hexlify, randomBytes } from "ethers";
import { MEMO_MAX, parsePayLink, payLink } from "./paylink";
import { pqAddress, pqKeys } from "./pq";

const viewPriv = hexlify(randomBytes(32));
const to = pqAddress(
  { owner: 12345n, viewPub: new SigningKey(viewPriv).compressedPublicKey },
  pqKeys(viewPriv).publicKey,
);
const hashOf = (link: string) => link.slice(link.indexOf("#"));

assert.deepEqual(parsePayLink(hashOf(payLink("https://x", to, "25", "dinner & drinks"))), {
  to,
  amount: "25",
  memo: "dinner & drinks",
});
assert.deepEqual(
  parsePayLink(`#send=${to}`),
  { to, amount: "", memo: "" },
  "the plain address link still works",
);
assert.equal(
  parsePayLink(`#send=${to.slice(0, -1)}${to.endsWith("x") ? "y" : "x"}`),
  null,
  "a broken address",
);
assert.equal(parsePayLink("#send=0x1234"), null);
assert.equal(parsePayLink(""), null);
for (const bad of ["-5", "0", "1e3", "12345678", "1.1234567", "abc", "1,5"])
  assert.equal(
    parsePayLink(`#send=${to}&amount=${encodeURIComponent(bad)}`)!.amount,
    "",
    `amount ${bad} dropped`,
  );
assert.equal(parsePayLink(`#send=${to}&amount=0.5`)!.amount, "0.5");
assert.equal(
  parsePayLink(hashOf(payLink("https://x", to, "", "  a\n\nb  " + "z".repeat(200))))!.memo.length,
  MEMO_MAX,
);
assert.equal(parsePayLink(hashOf(payLink("https://x", to, "", "  a\n\nb ")))!.memo, "a b");
assert.ok(
  !payLink("https://x", to, "-1").includes("amount"),
  "a bad amount is left out of the link",
);
console.log("paylink.check: ok");

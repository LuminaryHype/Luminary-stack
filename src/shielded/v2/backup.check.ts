// bun src/shielded/v2/backup.check.ts: a V2 backup round-trips for its own account only (another account's keys, or a
// classical key alone, cannot open it), the file shows nothing in the clear, and the chain check finds, counts and
// sums its notes: present and unspent, spent since, or not in the pool at all.
import assert from "node:assert/strict";
import { SigningKey, hexlify, randomBytes } from "ethers";
import { BACKUP_HEADER, checkBackup, makeBackup, openBackup } from "./backup";
import { pqKeys } from "./pq";

const account = () => {
  const viewPriv = hexlify(randomBytes(32));
  return {
    keys: { viewPriv, viewPub: new SigningKey(viewPriv).compressedPublicKey },
    pq: pqKeys(viewPriv),
    address: "lm-test",
  };
};
const A = account();
const notes = [
  {
    kind: 0n,
    asset: 7n,
    amount: 25_000_000n,
    blinding: 11n,
    label: 3n,
    commitment: 1001n,
    index: 0,
    spent: false,
  },
  {
    kind: 0n,
    asset: 7n,
    amount: 5_000_000n,
    blinding: 12n,
    label: 3n,
    commitment: 1002n,
    index: 1,
    spent: false,
  },
  {
    kind: 1n,
    asset: 7n,
    amount: 40_000_000n,
    blinding: 13n,
    label: 4n,
    commitment: 1003n,
    index: 2,
    spent: false,
  },
  {
    kind: 0n,
    asset: 7n,
    amount: 9n,
    blinding: 14n,
    label: 3n,
    commitment: 1004n,
    index: 3,
    spent: true,
  }, // history only
];
const file = await makeBackup({ ...A, notes }, 99901, "0xpool");
assert.ok(file.startsWith(BACKUP_HEADER + "\n0x51"), "a header, then a hybrid post-quantum seal");
assert.ok(!file.includes("25000000") && !file.includes("lm-test"), "nothing readable in the file");
const b = await openBackup(A, file);
assert.equal(b.notes.length, 3, "spent notes are left out");
assert.equal(b.chainId, 99901);
await assert.rejects(openBackup(account(), file), /another account/);
await assert.rejects(
  openBackup(
    { keys: A.keys, pq: { publicKey: A.pq.publicKey, secretKey: account().pq.secretKey } },
    file,
  ),
  "the classical key alone does not open it",
);
await assert.rejects(openBackup(A, "hello"), /not a Luminary V2 backup/);

// the chain now: note 0 and 2 in place (2 spent since), note 1 is not in the pool's tree
const leaves = [1001n, 999n, 1003n];
const r = checkBackup(b, leaves, (n) => n.commitment === "1003");
assert.equal(r.found, 2);
assert.equal(r.spentSince, 1);
assert.equal(r.missing.length, 1);
assert.deepEqual(r.unspent, { "0:7": 25_000_000n });
console.log(
  "backup.check: ok (sealed post-quantum to its own account, opened only there, every note checked against the chain)",
);

// bun src/shielded/v2/backup.check.ts: a V2 backup round-trips for its own account only (another account's keys, or a
// classical key alone, cannot open it), the file shows nothing in the clear, a file sealed to the account's public keys
// by anyone else is refused, a forged or repeated note is dropped, and the chain check finds, counts and sums its notes.
import assert from "node:assert/strict";
import { SigningKey, hexlify, randomBytes } from "ethers";
import { ownerPub, ready } from "../protocol";
import { BACKUP_HEADER, checkBackup, makeBackup, openBackup } from "./backup";
import { noteV2 } from "./notes";
import { pqKeys, sealPQ } from "./pq";

await ready();
const account = () => {
  const viewPriv = hexlify(randomBytes(32));
  const secret = BigInt(hexlify(randomBytes(31)));
  return {
    keys: {
      viewPriv,
      viewPub: new SigningKey(viewPriv).compressedPublicKey,
      secret,
      owner: ownerPub(secret),
    },
    pq: pqKeys(viewPriv),
    address: "lm-test",
  };
};
const A = account();
const note = (
  kind: bigint,
  amount: bigint,
  blinding: bigint,
  label: bigint,
  index: number,
  spent = false,
) => ({
  kind,
  asset: 7n,
  amount,
  blinding,
  label,
  commitment: noteV2(kind, 7n, amount, 0n, A.keys.owner, blinding, label),
  index,
  spent,
});
const notes = [
  note(0n, 25_000_000n, 11n, 3n, 0),
  note(0n, 5_000_000n, 12n, 3n, 1),
  note(1n, 40_000_000n, 13n, 4n, 2),
  note(0n, 9n, 14n, 3n, 3, true),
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

// anyone can seal to the account's public keys: a file not made by the account is refused
const fakeInner = JSON.stringify({
  v: 1,
  chainId: 99901,
  pool: "0xpool",
  address: "lm-test",
  at: "",
  notes: [],
  orders: [],
});
const forged = `${BACKUP_HEADER}\n${await sealPQ(A.keys.viewPub, A.pq.publicKey, JSON.stringify({ b: fakeInner, mac: "0x00" }))}\n`;
await assert.rejects(openBackup(A, forged), /not made by this account/);
// a note that is not the account's (wrong owner) or a repeated leaf is dropped, even in its own backup
const odd = {
  ...note(0n, 1_000_000_000n, 99n, 3n, 4),
  commitment: noteV2(0n, 7n, 1_000_000_000n, 0n, 12345n, 99n, 3n),
};
const withOdd = await openBackup(
  A,
  await makeBackup(
    { ...A, notes: [...notes, odd, note(0n, 25_000_000n, 11n, 3n, 0)] },
    99901,
    "0xpool",
  ),
);
assert.equal(withOdd.notes.length, 3, "a note of another owner and a repeated leaf are dropped");

// the chain now: notes 0 and 2 in place (2 spent since), note 1 is not in the pool's tree
const leaves = [notes[0]!.commitment, 999n, notes[2]!.commitment];
const r = checkBackup(b, leaves, (n) => n.commitment === notes[2]!.commitment.toString());
assert.equal(r.found, 2);
assert.equal(r.spentSince, 1);
assert.equal(r.missing.length, 1);
assert.deepEqual(r.unspent, { "0:7": 25_000_000n });
console.log(
  "backup.check: ok (sealed post-quantum to its own account and authenticated by it; forged files and notes refused; every note checked against the chain)",
);

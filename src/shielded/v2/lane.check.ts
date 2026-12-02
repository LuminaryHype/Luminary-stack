// bun src/shielded/v2/lane.check.ts: the attester's lane hash equals LaneDesk's (LANE_HASH below is pinned in
// contracts/test/v2/LaneFlow.t.sol too), and its signatures recover to the attesters in the order the desk checks.
import assert from "node:assert/strict";
import { Wallet, getBytes, verifyMessage } from "ethers";
import { type Lane, cancelHash, laneHash, signAll } from "./lane";

const LANE_HASH = "0xbcfb11a66afc4cf051b2f573f33c7c829d27ad87d9ef5deda65f167b5958394d";
// the lane of contracts/test/v2/LaneFlow.t.sol (chain 31337)
const lane: Lane = {
  srcChain: 31337n,
  srcDesk: "0x00000000000000000000000000000000000d0001",
  srcAsset: "0x00000000000000000000000000000000000c0001",
  id: 0n,
  destChain: 31337n,
  destDesk: "0x00000000000000000000000000000000000d0002",
  destAsset: "0x00000000000000000000000000000000000c0002",
  kind: 1,
  amount: 40_000_000n,
  exit: "0x0000000000000000000000000000000000000e71",
};
const h = laneHash(lane);
if (process.argv.includes("--print")) console.log(h);
assert.equal(h, LANE_HASH, "the contract's laneHash of this lane (asserted in LaneFlow.t.sol)");
assert.notEqual(cancelHash(lane), h, "a cancel is not the lane");

const attesters = [0, 1, 2].map(() => new Wallet(Wallet.createRandom().privateKey));
const sigs = signAll(attesters, h);
const signers = sigs.map((s) => verifyMessage(getBytes(h), s));
assert.deepEqual(signers, [...signers].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)), "ascending signers");
assert.deepEqual(new Set(signers), new Set(attesters.map((w) => w.address)));
console.log(`lane.check (v2): ok (lane hash ${h})`);

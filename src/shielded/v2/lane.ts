// The lane attester (contracts/src/v2/LaneDesk.sol): what the lane service signs once it has seen a LaneOut on the source
// side, the same record and hash as the contract's `laneHash`, and the cancel of a lane that will never be attested.
// A signature is EIP-191 over the 32-byte hash; LaneDesk wants them sorted by signer address.
import { AbiCoder, Wallet, getBytes, keccak256, toUtf8Bytes } from "ethers";

export interface Lane {
  srcChain: bigint;
  srcDesk: string;
  srcAsset: string;
  id: bigint;
  destChain: bigint;
  destDesk: string;
  destAsset: string;
  kind: number;
  amount: bigint;
  exit: string;
}

const LANE = keccak256(toUtf8Bytes("luminary.lane"));
const CANCEL = keccak256(toUtf8Bytes("luminary.lane.cancel"));
const abi = AbiCoder.defaultAbiCoder();
const TUPLE = "tuple(uint256,address,address,uint256,uint256,address,address,uint8,uint256,address)";

export const laneHash = (l: Lane) =>
  keccak256(abi.encode(["bytes32", TUPLE], [LANE, [l.srcChain, l.srcDesk, l.srcAsset, l.id, l.destChain, l.destDesk, l.destAsset, l.kind, l.amount, l.exit]]));

export const cancelHash = (l: Lane) => keccak256(abi.encode(["bytes32", "bytes32"], [CANCEL, laneHash(l)]));

/** One attester's signature over `digest` (the lane's hash, or its cancel). */
export const sign = (attester: Wallet, digest: string) => attester.signMessageSync(getBytes(digest));

/** Signatures of `attesters` over `digest`, in the ascending signer order LaneDesk checks. */
export const signAll = (attesters: Wallet[], digest: string) =>
  [...attesters].sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1)).map((w) => sign(w, digest));

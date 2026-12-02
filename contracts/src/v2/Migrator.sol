// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AuctionPool} from "../AuctionPool.sol";
import {PoolV2} from "./PoolV2.sol";

/// @title Migrator (Luminary V2): moves value out of the V1 pool into a V2 note
/// @notice V1 cannot be changed, and anyone may submit a V1 withdrawal proof. So the V1 withdrawal pays a per-migration
/// escrow address derived (CREATE2) from the exact V2 intent: asset, amount, note kind, V2 commitment and the user's exit
/// address. Whoever completes the migration (the user, a relayer, or someone who copied the V1 proof) can only produce
/// that exact V2 deposit, once. If V2 will not take it (entries paused, the exit address screened out, or the label the
/// V2 proof expects moved on), the exit address can bail and take the tokens directly. Nothing can be stranded.
/// Privacy: V1 shows a withdrawal of `amount` to a fresh escrow address and V2 a deposit labelled for the exit address;
/// the V1 note's owner stays hidden. Use a fresh exit address: a ragequit of migrated value pays it.
contract Migrator {
    struct Intent {
        address asset; // the V1 note's asset (address 0 = the native coin)
        uint256 amount; // what the V1 withdrawal releases to the escrow
        uint8 kind; // the V2 note's kind: asset or margin
        bytes32 commitment; // the V2 note
        address exitTo; // owns the V2 note's label (ragequit pays it) and may bail
    }

    AuctionPool public immutable v1;
    PoolV2 public immutable v2;

    event Migrated(bytes32 indexed intent, address indexed escrow, address indexed exitTo, address asset, uint256 amount);
    event Bailed(bytes32 indexed intent, address indexed escrow, address indexed exitTo, address asset, uint256 amount);

    error WrongEscrow();
    error NotExitAddress();
    error ShortEscrow();
    error TransferFailed();

    constructor(AuctionPool v1_, PoolV2 v2_) {
        v1 = v1_;
        v2 = v2_;
    }

    receive() external payable {} // escrows hand native coin over here

    function intentHash(Intent calldata i) public pure returns (bytes32) {
        return keccak256(abi.encode(i.asset, i.amount, i.kind, i.commitment, i.exitTo));
    }

    /// The escrow address of `i`: where the V1 withdrawal must pay.
    function escrowOf(Intent calldata i) public view returns (address) {
        bytes32 code = keccak256(abi.encodePacked(type(MigrationEscrow).creationCode, abi.encode(i.asset)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), intentHash(i), code)))));
    }

    /// @notice One step: run the V1 withdrawal to the escrow, then the V2 deposit. `t` must pay `i.amount` of `i.asset`
    /// to `escrowOf(i)`; V1 checks its own proof (and its association rules).
    function migrate(AuctionPool.Transaction calldata t, bytes calldata v1Proof, bytes calldata v1Memo, Intent calldata i, bytes calldata v2Proof)
        external
    {
        if (t.to != escrowOf(i) || t.asset != i.asset || t.released != i.amount) revert WrongEscrow();
        v1.transact(t, v1Proof, v1Memo);
        complete(i, v2Proof);
    }

    /// @notice Finish a migration whose V1 withdrawal already paid the escrow (for example, after someone submitted the
    /// V1 proof alone). Only ever makes `i`'s exact V2 deposit, and only once.
    function complete(Intent calldata i, bytes calldata v2Proof) public {
        address escrow = _sweep(i);
        if (i.asset == address(0)) {
            v2.depositFor{value: i.amount}(i.exitTo, i.kind, i.asset, i.amount, i.commitment, v2Proof);
        } else {
            _approve(i.asset, address(v2), i.amount);
            v2.depositFor(i.exitTo, i.kind, i.asset, i.amount, i.commitment, v2Proof);
        }
        emit Migrated(intentHash(i), escrow, i.exitTo, i.asset, i.amount);
    }

    /// @notice The exit address takes the escrowed value as plain tokens instead (V2 would not take the deposit). Once.
    function bail(Intent calldata i) external {
        if (msg.sender != i.exitTo) revert NotExitAddress();
        address escrow = _sweep(i);
        if (i.asset == address(0)) {
            (bool ok,) = i.exitTo.call{value: i.amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _transfer(i.asset, i.exitTo, i.amount);
        }
        emit Bailed(intentHash(i), escrow, i.exitTo, i.asset, i.amount);
    }

    /// Deploys `i`'s escrow, which hands everything it holds to this contract. A second deploy of the same escrow
    /// reverts, so an intent completes or bails exactly once. Needs at least `i.amount` to have arrived.
    function _sweep(Intent calldata i) private returns (address escrow) {
        uint256 before = _balance(i.asset);
        escrow = address(new MigrationEscrow{salt: intentHash(i)}(i.asset));
        if (_balance(i.asset) - before < i.amount) revert ShortEscrow();
    }

    function _balance(address asset) private view returns (uint256) {
        if (asset == address(0)) return address(this).balance;
        (bool ok, bytes memory ret) = asset.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }

    function _approve(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _transfer(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}

/// A one-shot escrow: deployed at the address a V1 withdrawal already paid, it hands everything it holds of `asset` to
/// the Migrator in its constructor and keeps no code that could move anything later.
contract MigrationEscrow {
    constructor(address asset) {
        if (asset == address(0)) {
            (bool ok,) = msg.sender.call{value: address(this).balance}("");
            require(ok);
        } else {
            (, bytes memory ret) = asset.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
            uint256 held = abi.decode(ret, (uint256));
            (bool ok, bytes memory r) = asset.call(abi.encodeWithSelector(0xa9059cbb, msg.sender, held));
            require(ok && (r.length == 0 || abi.decode(r, (bool))));
        }
        assembly {
            return(0, 0) // no runtime code
        }
    }
}

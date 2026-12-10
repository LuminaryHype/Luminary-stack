// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title CreatorFeeSplitter (Luminary, Elysium)
/// @notice Receives LUMI's Montra creator fees (paid in HYPE) and splits them, fixed forever: 70% to operations, 30% to
/// the reserve (the 2-of-3 Safe). No owner, no upgrade, no way to change either address or the split. Every fee that
/// arrives and every split is an event, so the contract's history is the public record of creator fees. Anyone may
/// call `split`.
contract CreatorFeeSplitter {
    uint256 public constant OPS_BPS = 7_000;
    address public immutable ops;
    address public immutable reserve;
    bool private locked;

    event Received(address indexed from, uint256 amount);
    event Split(uint256 total, uint256 toOps, uint256 toReserve);

    error ZeroAddress();
    error TransferFailed();
    error Reentrancy();

    constructor(address ops_, address reserve_) {
        if (ops_ == address(0) || reserve_ == address(0)) revert ZeroAddress();
        ops = ops_;
        reserve = reserve_;
    }

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }

    /// Sends the whole balance: 70% to operations, the rest (rounding dust included) to the reserve.
    function split() external {
        if (locked) revert Reentrancy();
        locked = true;
        uint256 total = address(this).balance;
        if (total != 0) {
            uint256 toOps = (total * OPS_BPS) / 10_000;
            uint256 toReserve = total - toOps;
            _send(ops, toOps);
            _send(reserve, toReserve);
            emit Split(total, toOps, toReserve);
        }
        locked = false;
    }

    function _send(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}

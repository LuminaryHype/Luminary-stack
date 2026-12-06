// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {HyperCore} from "./HyperCore.sol";

interface IERC20Min {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// @title OutcomeProbe (HIP-4 measurement, HyperEVM mainnet, dust only)
/// @notice A throwaway contract account that answers the one question OutcomeDesk rests on: can a contract split, sell,
/// merge and settle HIP-4 outcome shares through CoreWriter (Private Outcomes backend spec, tests T1, T6, T7, T8)?
/// Owner-only, holds a few dollars, and can only send USDC back to its owner: nothing here is part of the protocol.
/// scripts/hip4-probe.ts drives it and reads every effect back from the precompiles and the info API (CoreWriter
/// failures are silent, so an action counts only once its effect is read back).
/// Read facts it relies on, checked on 999 (6 Dec 2026): an outcome side `encoding = 10 * outcome + side` is spot
/// token `100_000_000 + encoding` for the spot-balance precompile (0x801, one share = 10^5 wei) and the spot-price
/// precompile (0x808), and order asset `100_000_000 + encoding` for action 1 (docs).
contract OutcomeProbe {
    uint32 public constant OUTCOME_OFFSET = 100_000_000;
    address public immutable owner;
    IERC20Min public immutable usdc;

    error NotOwner();
    error TransferFailed();

    constructor(address usdc_) {
        owner = msg.sender;
        usdc = IERC20Min(usdc_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// Pulls `amount` USDC (6 decimals) from the owner and credits this account's HyperCore spot balance (Circle's
    /// CoreDepositWallet). The first credit activates the account; HyperCore keeps 1 USDC for that.
    function toCore(uint256 amount) external onlyOwner {
        if (!usdc.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        HyperCore.bridgeIn(address(usdc), 0, amount);
    }

    /// Action 17 split (op 0) or merge (op 1) of `wei_` on `outcome`.
    function outcomeOp(uint8 op, uint32 outcome, uint64 wei_) external onlyOwner {
        HyperCore.outcomeOp(op, outcome, wei_);
    }

    /// Action 1, IOC, on outcome side `encoding`; price and size are 10^8 · the human value.
    function order(uint32 encoding, bool isBuy, uint64 limitPx, uint64 sz) external onlyOwner {
        HyperCore.limitOrder(OUTCOME_OFFSET + encoding, isBuy, limitPx, sz, false, 0);
    }

    /// Moves `wei_` (HyperCore USDC, 8 decimals) back to this contract on HyperEVM.
    function toEvm(uint64 wei_) external onlyOwner {
        HyperCore.sendAsset(HyperCore.systemAddress(0), 0, wei_);
    }

    /// Sends this contract's HyperEVM USDC to the owner.
    function sweep() external onlyOwner {
        if (!usdc.transfer(owner, usdc.balanceOf(address(this)))) revert TransferFailed();
    }
}

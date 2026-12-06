// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {HyperCore} from "./HyperCore.sol";

interface IERC20Probe {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// @title PerpProbe (HIP-3 stock perps measurement, HyperEVM mainnet, dust only)
/// @notice A throwaway contract account that answers what a stock-ticket desk rests on: can a contract move USDC margin
/// to a builder dex (xyz, dex 1) and trade its perps through CoreWriter? Owner-only, holds a few dollars, and can only
/// send USDC back to its owner. scripts/hip3-probe.ts drives it and reads every effect back from the precompiles.
/// Read facts it relies on (999, 7 Dec 2026): xyz is dex 1 with USDC (token 0) as collateral; the precompiles index its
/// perps as 10,000 · dex + index (10002 = xyz:NVDA), and its margin summary is precompile 0x80F with dex 1.
contract PerpProbe {
    address public immutable owner;
    IERC20Probe public immutable usdc;

    error NotOwner();
    error TransferFailed();

    constructor(address usdc_) {
        owner = msg.sender;
        usdc = IERC20Probe(usdc_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// Pulls `amount` USDC (6 decimals) from the owner and credits this account's HyperCore spot balance.
    function toCore(uint256 amount) external onlyOwner {
        if (!usdc.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        HyperCore.bridgeIn(address(usdc), 0, amount);
    }

    /// Moves `wei_` HyperCore USDC (8 decimals) between this account's own dexes (spot = type(uint32).max).
    function move(uint32 fromDex, uint32 toDex, uint64 wei_) external onlyOwner {
        HyperCore.moveBetweenDexes(fromDex, toDex, 0, wei_);
    }

    /// Action 1, IOC, on the perp the precompiles call `perp`; price and size are 10^8 · the human value.
    function order(uint32 perp, bool isBuy, uint64 limitPx, uint64 sz) external onlyOwner {
        HyperCore.limitOrder(HyperCore.perpAsset(perp), isBuy, limitPx, sz, false, 0);
    }

    /// Moves `wei_` (HyperCore spot USDC, 8 decimals) back to this contract on HyperEVM.
    function toEvm(uint64 wei_) external onlyOwner {
        HyperCore.sendAsset(HyperCore.systemAddress(0), 0, wei_);
    }

    /// Sends this contract's HyperEVM USDC to the owner.
    function sweep() external onlyOwner {
        if (!usdc.transfer(owner, usdc.balanceOf(address(this)))) revert TransferFailed();
    }
}

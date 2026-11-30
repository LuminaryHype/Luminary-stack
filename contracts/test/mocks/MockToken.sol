// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "./ERC20.sol";

/// A mintable ERC-20 with any decimals, standing in for a market token.
contract MockToken is ERC20 {
    constructor(string memory symbol_, uint8 decimals_) ERC20(symbol_, symbol_, decimals_) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

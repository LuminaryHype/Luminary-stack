// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {HyperCore} from "../../src/v2/HyperCore.sol";
import {PerpProbe} from "../../src/v2/PerpProbe.sol";
import {HyperCoreSim, MockDepositWallet} from "./CoreDesk.t.sol";
import {Token} from "./PoolV2.t.sol";

/// The HIP-3 probe sends exactly the CoreWriter payloads the measurement script expects, and only its owner can act.
contract PerpProbeTest is HyperCoreSim {
    Token usdc;
    PerpProbe probe;

    function setUp() public {
        _install();
        usdc = new Token();
        MockDepositWallet wallet = new MockDepositWallet(address(usdc));
        _set(HyperCore.TOKEN_INFO, abi.encode(uint64(0)), abi.encode(HyperCore.TokenInfo("USDC", new uint64[](0), 0, address(0), address(wallet), 8, 8, -2)));
        probe = new PerpProbe(address(usdc));
        usdc.mint(address(this), 10e6);
        usdc.approve(address(probe), type(uint256).max);
    }

    function test_payloads() public {
        probe.toCore(5e6);
        probe.move(type(uint32).max, 1, 4e8); // spot -> xyz
        assertEq(
            writer.data(0),
            abi.encodePacked(uint8(1), uint24(13), abi.encode(address(probe), address(0), type(uint32).max, uint32(1), uint64(0), uint64(4e8)))
        );
        probe.order(10002, true, 140e8, 8e6); // xyz:NVDA, read as 10002, ordered as 110002
        assertEq(
            writer.data(1),
            abi.encodePacked(uint8(1), uint24(1), abi.encode(uint32(110_002), true, uint64(140e8), uint64(8e6), false, uint8(3), uint128(0)))
        );
        probe.order(3, false, 1e8, 1e8); // a main-dex perp keeps its index
        assertEq(writer.data(2), abi.encodePacked(uint8(1), uint24(1), abi.encode(uint32(3), false, uint64(1e8), uint64(1e8), false, uint8(3), uint128(0))));
        usdc.mint(address(probe), 2e6);
        probe.sweep();
        assertEq(usdc.balanceOf(address(this)), 7e6);
    }

    function test_owner_only() public {
        vm.startPrank(address(0xBEEF));
        vm.expectRevert(PerpProbe.NotOwner.selector);
        probe.move(type(uint32).max, 1, 1);
        vm.expectRevert(PerpProbe.NotOwner.selector);
        probe.order(10002, true, 1, 1);
        vm.expectRevert(PerpProbe.NotOwner.selector);
        probe.toEvm(1);
        vm.expectRevert(PerpProbe.NotOwner.selector);
        probe.sweep();
    }
}

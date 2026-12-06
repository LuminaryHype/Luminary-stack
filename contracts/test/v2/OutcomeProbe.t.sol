// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {HyperCore} from "../../src/v2/HyperCore.sol";
import {OutcomeProbe} from "../../src/v2/OutcomeProbe.sol";
import {HyperCoreSim, MockDepositWallet} from "./CoreDesk.t.sol";
import {Token} from "./PoolV2.t.sol";

/// The HIP-4 probe sends exactly the CoreWriter payloads the measurement script expects, and only its owner can act.
contract OutcomeProbeTest is HyperCoreSim {
    Token usdc;
    OutcomeProbe probe;
    MockDepositWallet wallet;

    function setUp() public {
        _install();
        usdc = new Token();
        wallet = new MockDepositWallet(address(usdc));
        _set(HyperCore.TOKEN_INFO, abi.encode(uint64(0)), abi.encode(HyperCore.TokenInfo("USDC", new uint64[](0), 0, address(0), address(wallet), 8, 8, -2)));
        probe = new OutcomeProbe(address(usdc));
        usdc.mint(address(this), 10e6);
        usdc.approve(address(probe), type(uint256).max);
    }

    function test_payloads() public {
        probe.toCore(5e6);
        assertEq(wallet.lastFrom(), address(probe));
        assertEq(wallet.lastAmount(), 5e6);
        assertEq(wallet.lastDex(), type(uint32).max);

        probe.outcomeOp(0, 61533, 3e5);
        assertEq(writer.data(0), abi.encodePacked(uint8(1), uint24(17), abi.encode(uint8(0), uint32(0), uint32(61533), uint64(3e5))));
        probe.order(615330, false, 30_000_000, 1e8);
        assertEq(
            writer.data(1),
            abi.encodePacked(uint8(1), uint24(1), abi.encode(uint32(100_615_330), false, uint64(30_000_000), uint64(1e8), false, uint8(3), uint128(0)))
        );
        probe.toEvm(1e8);
        assertEq(
            writer.data(2),
            abi.encodePacked(uint8(1), uint24(13), abi.encode(HyperCore.systemAddress(0), address(0), type(uint32).max, type(uint32).max, uint64(0), uint64(1e8)))
        );

        usdc.mint(address(probe), 2e6);
        probe.sweep();
        assertEq(usdc.balanceOf(address(this)), 7e6);
    }

    function test_owner_only() public {
        vm.startPrank(address(0xBEEF));
        vm.expectRevert(OutcomeProbe.NotOwner.selector);
        probe.outcomeOp(0, 1, 1);
        vm.expectRevert(OutcomeProbe.NotOwner.selector);
        probe.order(10, true, 1, 1);
        vm.expectRevert(OutcomeProbe.NotOwner.selector);
        probe.toEvm(1);
        vm.expectRevert(OutcomeProbe.NotOwner.selector);
        probe.sweep();
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {CoreDesk} from "../../src/v2/CoreDesk.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {RefReader} from "../../src/v2/RefReader.sol";
import {Reserve} from "../../src/v2/Reserve.sol";
import {SquareMath, SquareVault} from "../../src/v2/SquareVault.sol";
import {HyperCoreSim} from "./CoreDesk.t.sol";
import {Token} from "./PoolV2.t.sol";

/// Exposes SquareMath to tests.
contract MathHarness {
    function ln(int256 x) external pure returns (int256) {
        return SquareMath.lnWad(x);
    }

    function exp(int256 y) external pure returns (int256) {
        return SquareMath.expWad(y);
    }
}

contract SquareVaultTest is HyperCoreSim {
    MarketRegistry registry;
    RefReader ref;
    CoreDesk desk;
    Reserve reserve;
    SquareVault vault;
    Token usdc;
    MathHarness math;
    address owner = makeAddr("timelock");
    address keeper = makeAddr("hedge-keeper");
    address settler = makeAddr("square-calls");
    uint32 constant SQ = 6;
    uint64 constant PERIOD = 17.5 days;

    function setUp() public {
        vm.warp(1_000_000);
        _install();
        _asset(BTC, BTC_SZ);
        _price(60_000);
        math = new MathHarness();
        registry = new MarketRegistry(owner, owner);
        MarketRegistry.Market memory m;
        m.kind = MarketRegistry.Kind.Square;
        m.refSource = MarketRegistry.RefSource.HyperCore;
        m.quote = address(0x7e8);
        m.coreIndex = BTC;
        m.unit = 1;
        m.bandBps = 100;
        m.maxAge = 60;
        m.callInterval = 300;
        m.maxLeverageX10 = 30;
        m.netCap = 1_000e6; // 1,000 BTC
        m.listed = true;
        vm.prank(owner);
        registry.setMarket(SQ, m);
        ref = new RefReader(registry, 100);
        usdc = new Token();
        desk = new CoreDesk(owner, registry, address(usdc), 0, 0);
        reserve = new Reserve(owner, address(usdc));
        vault = new SquareVault(owner, registry, ref, desk, reserve);
        vm.startPrank(owner);
        vault.setSquare(SQ, 60_000e6, PERIOD, 10_000_000e6, 0); // index = price at $60,000; $10M cap
        vault.setKeeper(keeper);
        vault.setSettler(settler);
        desk.setPool(address(vault), true);
        desk.setKeeper(keeper);
        desk.setLimits(30, 30, 30 seconds, 100_000_000e6);
        vm.stopPrank();
        _exists(address(desk), true);
        _position(address(desk), BTC, 0);
        _margin(address(desk), 10_000_000e6, 0);
    }

    function _price(uint64 usd) internal {
        _prices(BTC, usd * 10, usd * 10); // szDecimals 5
    }

    function test_ln_and_exp() public view {
        assertEq(math.ln(1e18), 0);
        assertApproxEqAbs(math.ln(1.25e18), 223_143_551_314_209_755, 1e6); // ln 1.25
        assertApproxEqAbs(math.ln(0.8e18), -223_143_551_314_209_755, 1e6);
        assertApproxEqAbs(math.exp(0.1e18), 1_105_170_918_075_647_624, 1e6); // e^0.1
        assertApproxEqAbs(math.exp(-1e18), 367_879_441_171_442_321, 1e6); // e^-1
        assertApproxEqAbs(math.exp(math.ln(1.4e18)), 1.4e18, 1e6);
    }

    function test_the_index_is_the_square_of_the_price() public {
        (uint256 idx,) = vault.index(SQ);
        assertEq(idx, 60_000e6);
        _price(66_000); // +10%: the index gains 21%
        (idx,) = vault.index(SQ);
        assertEq(idx, 72_600e6);
        assertEq(vault.value(SQ, 2e6), 145_200e6, "two notes");
    }

    function test_holders_pay_when_the_notes_trade_above_the_index() public {
        vm.prank(settler);
        vault.recordMark(SQ, 63_000e6); // the call cleared a note 5% above the index
        vm.warp(block.timestamp + PERIOD);
        vault.accrue(SQ);
        assertApproxEqRel(vault.squares(SQ).normFactor, uint256(1e18) * 100 / 105, 1e9); // (1/1.05)^1
    }

    function test_and_are_paid_below_it_half_a_period_at_a_time() public {
        vm.prank(settler);
        vault.recordMark(SQ, 57_000e6); // 5% below
        vm.warp(block.timestamp + PERIOD / 2);
        vault.accrue(SQ);
        assertApproxEqRel(vault.squares(SQ).normFactor, 1_025_978_352_085_154_100, 1e9); // (1/0.95)^0.5
    }

    function test_the_mark_is_clamped_and_time_is_capped() public {
        vm.prank(settler);
        vault.recordMark(SQ, 120_000e6); // 200% of the index: clamped to 140%
        vm.warp(block.timestamp + 3 * PERIOD); // three periods unaccrued: counted as one
        vault.accrue(SQ);
        assertApproxEqRel(vault.squares(SQ).normFactor, uint256(1e18) * 10 / 14, 1e9);
    }

    function test_mints_stop_at_the_cap() public {
        vm.startPrank(settler);
        assertEq(vault.onMint(SQ, 100e6), 6_000_000e6); // 100 notes at $60,000
        vm.expectRevert(SquareVault.OverCap.selector);
        vault.onMint(SQ, 70e6); // $10.2M
        vault.onMint(SQ, 66e6);
        assertEq(vault.onRedeem(SQ, 16e6), 960_000e6);
        vm.stopPrank();
        assertEq(vault.squares(SQ).units, 150e6);
        vm.expectRevert(SquareVault.NotSettler.selector);
        vault.onMint(SQ, 1);
    }

    function test_the_hedge_is_twice_the_value_through_coredesk() public {
        vm.prank(settler);
        vault.onMint(SQ, 10e6); // $600,000 of notes
        assertEq(vault.hedgeTarget(SQ), 20e6, "a 20 BTC long");

        vm.prank(keeper);
        vault.rehedge(SQ, 60_100e6);
        (,,,, bool reduceOnly,,) = _order(0);
        assertFalse(reduceOnly);
        _deliver(0, 100);
        vm.warp(block.timestamp + 30);
        vm.prank(keeper);
        desk.confirm(0, 20e6, 60_000e6);
        vault.syncHedge(SQ);
        assertEq(vault.squares(SQ).hedged, 20e6);

        _price(61_000); // +1.7%: not enough for anyone but the keeper
        vm.expectRevert(SquareVault.NotMoved.selector);
        vault.rehedge(SQ, 61_100e6);
        _price(61_300); // +2.2%: anyone may, and the target grows with the price
        vault.rehedge(SQ, 61_400e6);
        int256 target = vault.hedgeTarget(SQ);
        assertGt(target, 20e6);
        vm.expectRevert(SquareVault.Pending.selector);
        vault.rehedge(SQ, 61_400e6);
    }

    function _order(uint256 i) internal view returns (uint32, bool, uint64, uint64, bool, uint8, uint128) {
        bytes memory d = writer.data(i);
        bytes memory fields = new bytes(d.length - 4);
        for (uint256 j; j < fields.length; j++) {
            fields[j] = d[j + 4];
        }
        return abi.decode(fields, (uint32, bool, uint64, uint64, bool, uint8, uint128));
    }

    function test_products_on_the_same_perp_share_one_intent_at_a_time() public {
        address tickets = makeAddr("tickets");
        vm.prank(owner);
        desk.setPool(tickets, true);
        vm.prank(settler);
        vault.onMint(SQ, 10e6);
        vm.prank(keeper);
        vault.rehedge(SQ, 60_100e6);
        vm.prank(tickets);
        vm.expectRevert(CoreDesk.Busy.selector); // BTC already has an order in flight
        desk.openIntent(1, SQ, 1e6, 60_000e6);
    }

    function test_a_haircut_only_once_the_reserve_is_empty() public {
        usdc.mint(address(this), 1e6);
        usdc.approve(address(reserve), 1e6);
        reserve.fund(reserve.SQUARE(), 1e6);
        vm.startPrank(owner);
        vm.expectRevert(SquareVault.ReserveNotEmpty.selector);
        vault.setHaircut(SQ, 0.9e18);
        reserve.setDrawer(owner);
        reserve.draw(reserve.SQUARE(), 1e6, owner, "gap");
        vault.setHaircut(SQ, 0.9e18);
        vm.stopPrank();
        assertEq(vault.value(SQ, 1e6), 54_000e6, "redemptions cut to 90%");
        vm.prank(owner);
        vault.setHaircut(SQ, 1e18);
        assertEq(vault.value(SQ, 1e6), 60_000e6);
    }

    function test_a_premium_floor_charges_holders_even_at_the_index() public {
        vm.prank(owner);
        vault.setSquare(SQ, 60_000e6, PERIOD, 10_000_000e6, 300); // at least 3%
        vm.prank(settler);
        vault.recordMark(SQ, 60_000e6); // the notes traded at the index
        vm.warp(block.timestamp + PERIOD);
        vault.accrue(SQ);
        assertApproxEqRel(vault.squares(SQ).normFactor, uint256(1e18) * 100 / 103, 1e9);
        vm.prank(owner);
        vm.expectRevert(SquareVault.BadSquare.selector); // at most the 140% clamp
        vault.setSquare(SQ, 60_000e6, PERIOD, 1, 4001);
    }

    function test_owner_settings() public {
        vm.startPrank(owner);
        vm.expectRevert(SquareVault.BadSquare.selector); // scale and period are fixed
        vault.setSquare(SQ, 1, PERIOD, 1, 0);
        vault.setSquare(SQ, 60_000e6, PERIOD, 1, 0); // the cap can change
        vm.expectRevert(SquareVault.AlreadySet.selector);
        vault.setSettler(owner);
        vm.stopPrank();
        vm.expectRevert(SquareVault.NotOwner.selector);
        vault.setKeeper(address(this));
    }
}

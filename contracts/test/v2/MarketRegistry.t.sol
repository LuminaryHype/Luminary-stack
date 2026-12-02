// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";

contract MarketRegistryTest is Test {
    MarketRegistry reg;
    address owner = address(0xA11CE);
    address guardian = address(0x6A2D);
    address stranger = address(0xBAD);
    address constant USDC = address(0x0C);
    address constant WHYPE = address(0x0E);
    address constant FEED = address(0x0F);

    function setUp() public {
        reg = new MarketRegistry(owner, guardian);
    }

    function spot() internal pure returns (MarketRegistry.Market memory m) {
        m.kind = MarketRegistry.Kind.Spot;
        m.refSource = MarketRegistry.RefSource.Chainlink;
        m.asset = WHYPE;
        m.quote = USDC;
        m.feed = FEED;
        m.unit = 1e12;
        m.bandBps = 500;
        m.maxAge = 25 hours;
        m.callInterval = 8 hours;
        m.minParticipants = 2;
        m.listed = true;
    }

    function perp() internal pure returns (MarketRegistry.Market memory m) {
        m.kind = MarketRegistry.Kind.Perp;
        m.refSource = MarketRegistry.RefSource.HyperCore;
        m.quote = USDC;
        m.coreIndex = 159; // a HyperCore perp index
        m.unit = 1;
        m.bandBps = 100;
        m.maxAge = 3;
        m.callInterval = 5 minutes;
        m.maxLeverageX10 = 30;
        m.orderCap = 1e9;
        m.callCap = 1e10;
        m.netCap = 5e10;
        m.minParticipants = 3;
        m.listed = true;
    }

    function test_lists_spot_and_perp_markets() public {
        vm.startPrank(owner);
        reg.setMarket(1, spot());
        reg.setMarket(2, perp());
        vm.stopPrank();
        assertTrue(reg.isListed(1) && reg.isListed(2));
        assertEq(reg.market(2).maxLeverageX10, 30);
        assertEq(reg.market(1).feed, FEED);
        uint32[] memory ids = reg.marketIds();
        assertEq(ids.length, 2);
        assertEq(ids[0], 1);
        assertEq(ids[1], 2);
    }

    function test_only_the_owner_sets_markets() public {
        vm.prank(stranger);
        vm.expectRevert(MarketRegistry.NotOwner.selector);
        reg.setMarket(1, spot());
        vm.prank(guardian);
        vm.expectRevert(MarketRegistry.NotOwner.selector);
        reg.setMarket(1, spot());
    }

    function test_changing_a_market_keeps_one_id_and_its_kind_and_unit() public {
        vm.startPrank(owner);
        reg.setMarket(1, spot());
        MarketRegistry.Market memory m = spot();
        m.bandBps = 300;
        reg.setMarket(1, m); // other fields can change
        assertEq(reg.market(1).bandBps, 300);
        assertEq(reg.marketIds().length, 1, "no duplicate id");

        m.unit = 1e6;
        vm.expectRevert(abi.encodeWithSelector(MarketRegistry.BadMarket.selector, "unit is fixed"));
        reg.setMarket(1, m);

        MarketRegistry.Market memory asPerp = perp();
        vm.expectRevert(abi.encodeWithSelector(MarketRegistry.BadMarket.selector, "kind is fixed"));
        reg.setMarket(1, asPerp);
        vm.stopPrank();
    }

    function test_guardian_halts_and_only_the_owner_relists() public {
        vm.prank(owner);
        reg.setMarket(2, perp());
        vm.prank(stranger);
        vm.expectRevert(MarketRegistry.NotGuardian.selector);
        reg.haltMarket(2);
        vm.prank(guardian);
        reg.haltMarket(2);
        assertFalse(reg.isListed(2));
        vm.prank(guardian);
        vm.expectRevert(MarketRegistry.NotOwner.selector);
        reg.setMarket(2, perp());
        vm.prank(owner);
        reg.setMarket(2, perp());
        assertTrue(reg.isListed(2));
        vm.prank(guardian);
        vm.expectRevert(MarketRegistry.UnknownMarket.selector);
        reg.haltMarket(99);
    }

    function _rejects(MarketRegistry.Market memory m, string memory reason) internal {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MarketRegistry.BadMarket.selector, reason));
        reg.setMarket(7, m);
    }

    function test_rejects_unsafe_markets() public {
        MarketRegistry.Market memory m;

        m = perp();
        m.refSource = MarketRegistry.RefSource.Chainlink;
        m.feed = FEED;
        m.coreIndex = 0;
        _rejects(m, "leveraged kinds price off HyperCore");

        m = perp();
        m.netCap = 0;
        _rejects(m, "netCap");

        m = perp();
        m.maxLeverageX10 = 101;
        _rejects(m, "leverage");

        m = perp();
        m.maxLeverageX10 = 5;
        _rejects(m, "leverage");

        m = perp();
        m.asset = WHYPE;
        _rejects(m, "leveraged kinds hold no asset token");

        m = spot();
        m.maxLeverageX10 = 20;
        _rejects(m, "no leverage on this kind");

        m = spot();
        m.feed = address(0);
        _rejects(m, "Chainlink reference needs a feed only");

        m = perp();
        m.feed = FEED;
        _rejects(m, "HyperCore reference takes no feed");

        m = spot();
        m.asset = address(0);
        _rejects(m, "asset");

        m = spot();
        m.kind = MarketRegistry.Kind.Outcome;
        _rejects(m, "outcome markets price off HyperCore");

        m = perp();
        m.orderCap = m.callCap + 1;
        _rejects(m, "orderCap above callCap");

        m = spot();
        m.callInterval = 59;
        _rejects(m, "callInterval");

        m = spot();
        m.unit = 0;
        _rejects(m, "unit");

        m = spot();
        m.quote = address(0);
        _rejects(m, "quote");
    }

    function testFuzz_band_and_staleness_bounds(uint16 band, uint32 maxAge) public {
        MarketRegistry.Market memory m = spot();
        m.bandBps = band;
        m.maxAge = maxAge;
        bool ok = band != 0 && band <= reg.MAX_BAND_BPS() && maxAge != 0 && maxAge <= reg.MAX_STALENESS();
        vm.prank(owner);
        if (!ok) vm.expectRevert();
        reg.setMarket(1, m);
        if (ok) assertEq(reg.market(1).bandBps, band);
    }

    function test_two_step_ownership() public {
        vm.prank(owner);
        reg.transferOwnership(stranger);
        assertEq(reg.owner(), owner, "nothing moves until accepted");
        vm.prank(guardian);
        vm.expectRevert(MarketRegistry.NotPendingOwner.selector);
        reg.acceptOwnership();
        vm.prank(stranger);
        reg.acceptOwnership();
        assertEq(reg.owner(), stranger);
        vm.prank(owner);
        vm.expectRevert(MarketRegistry.NotOwner.selector);
        reg.setGuardian(address(0));
    }

    function test_unknown_market_reverts() public {
        vm.expectRevert(MarketRegistry.UnknownMarket.selector);
        reg.market(1);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {RefReader} from "../../src/v2/RefReader.sol";
import {Reserve} from "../../src/v2/Reserve.sol";
import {IFundingSource, TicketBook} from "../../src/v2/TicketBook.sol";
import {HyperCoreSim} from "./CoreDesk.t.sol";
import {FeeToken, Token} from "./PoolV2.t.sol";

contract ReserveTest is Test {
    Reserve reserve;
    Token usdc;
    address owner = makeAddr("timelock");
    address drawer = makeAddr("settlement");
    address treasury = makeAddr("treasury");
    address desk = makeAddr("desk");

    function setUp() public {
        usdc = new Token();
        reserve = new Reserve(owner, address(usdc));
        vm.prank(owner);
        reserve.setDrawer(drawer);
        usdc.mint(treasury, 1_000_000e6);
        vm.prank(treasury);
        usdc.approve(address(reserve), type(uint256).max);
    }

    function test_products_are_kept_apart() public {
        vm.startPrank(treasury);
        reserve.fund(reserve.TICKETS(), 100_000e6);
        reserve.fund(reserve.PERPS(), 50_000e6);
        vm.stopPrank();
        assertEq(reserve.balanceOf(0), 100_000e6);

        vm.startPrank(drawer);
        vm.expectRevert(Reserve.Insufficient.selector); // perps cannot reach the tickets' balance
        reserve.draw(1, 50_000e6 + 1, desk, "gap");
        reserve.draw(0, 60_000e6, desk, "gap");
        vm.stopPrank();
        assertEq(reserve.balanceOf(0), 40_000e6);
        assertEq(reserve.balanceOf(1), 50_000e6);
        assertEq(usdc.balanceOf(desk), 60_000e6);
    }

    function test_only_the_drawer_draws_and_the_owner_takes_nothing() public {
        vm.prank(treasury);
        reserve.fund(0, 100e6);
        vm.prank(owner);
        vm.expectRevert(Reserve.NotDrawer.selector);
        reserve.draw(0, 1, owner, "");
        vm.prank(owner);
        vm.expectRevert(Reserve.AlreadySet.selector);
        reserve.setDrawer(owner);
    }

    function test_a_draw_carries_its_reason() public {
        vm.prank(treasury);
        reserve.fund(2, 100e6);
        vm.expectEmit(address(reserve));
        emit Reserve.Drawn(2, desk, 7e6, "hedge-carry");
        vm.prank(drawer);
        reserve.draw(2, 7e6, desk, "hedge-carry");
    }

    function test_rules() public {
        vm.startPrank(treasury);
        vm.expectRevert(Reserve.BadProduct.selector);
        reserve.fund(3, 1);
        vm.expectRevert(Reserve.BadAmount.selector);
        reserve.fund(0, 0);
        vm.stopPrank();
    }

    function test_counts_what_arrived() public {
        FeeToken fee = new FeeToken();
        Reserve r = new Reserve(owner, address(fee));
        fee.mint(treasury, 100e6);
        vm.startPrank(treasury);
        fee.approve(address(r), type(uint256).max);
        r.fund(0, 100e6);
        vm.stopPrank();
        assertEq(r.balanceOf(0), 99e6); // 1% vanished on the way
    }
}

contract TicketBookTest is HyperCoreSim {
    MarketRegistry registry;
    RefReader ref;
    TicketBook book;
    address owner = makeAddr("timelock");
    uint32 constant TICKET = 3;
    uint128 constant STEP = 300e6; // $300

    function setUp() public {
        _install();
        registry = new MarketRegistry(owner, owner);
        MarketRegistry.Market memory m;
        m.kind = MarketRegistry.Kind.Ticket;
        m.refSource = MarketRegistry.RefSource.HyperCore;
        m.quote = address(0x7e8);
        m.coreIndex = BTC;
        m.unit = 1;
        m.bandBps = 100;
        m.maxAge = 60;
        m.callInterval = 300;
        m.maxLeverageX10 = 100;
        m.netCap = 10e6;
        m.listed = true;
        vm.prank(owner);
        registry.setMarket(TICKET, m);
        ref = new RefReader(registry, 100);
        book = new TicketBook(owner, registry, ref);
        vm.prank(owner);
        book.setStep(TICKET, STEP, 0);
        _asset(BTC, BTC_SZ);
    }

    function _price(uint64 usd) internal {
        uint64 raw = usd * 10; // szDecimals 5: raw = USD · 10
        _prices(BTC, raw, raw);
    }

    function test_a_long_bucket_dies_at_or_below_its_edge() public {
        _price(54_001);
        vm.expectRevert(TicketBook.NotCrossed.selector);
        book.liquidate(TICKET, true, 180); // edge $54,000
        _price(54_000);
        book.liquidate(TICKET, true, 180);
        assertEq(book.generation(TICKET, true, 180), 1);
        book.liquidate(TICKET, true, 180); // tickets opened since in the same bucket die too, if still crossed
        assertEq(book.generation(TICKET, true, 180), 2);
    }

    function test_a_short_bucket_dies_at_or_above_its_edge() public {
        _price(65_999);
        vm.expectRevert(TicketBook.NotCrossed.selector);
        book.liquidate(TICKET, false, 220); // edge $66,000
        _price(66_000);
        vm.expectEmit(address(book));
        emit TicketBook.Liquidated(TICKET, false, 220, 0, 66_000e6);
        book.liquidate(TICKET, false, 220);
        assertEq(book.generation(TICKET, false, 220), 1);
        assertEq(book.generation(TICKET, true, 220), 0, "the other side's bucket is untouched");
    }

    function test_nothing_dies_on_a_price_nobody_can_trust() public {
        _prices(BTC, 540_000, 600_000); // the mark is 11% off the oracle
        vm.expectRevert(TicketBook.NoPrice.selector);
        book.liquidate(TICKET, true, 180);
    }

    function test_a_fully_covered_long_never_dies() public {
        _price(1);
        vm.expectRevert(TicketBook.NotCrossed.selector);
        book.liquidate(TICKET, true, 0);
    }

    function test_the_grid_is_fixed_tickets_have_no_maintenance_perps_do() public {
        vm.startPrank(owner);
        vm.expectRevert(TicketBook.AlreadySet.selector);
        book.setStep(TICKET, 1, 0);
        MarketRegistry.Market memory m = registry.market(TICKET);
        m.kind = MarketRegistry.Kind.Perp;
        registry.setMarket(4, m);
        vm.expectRevert(TicketBook.BadMarket.selector); // a perp needs a maintenance margin
        book.setStep(4, STEP, 0);
        vm.expectRevert(TicketBook.BadMarket.selector); // at most 20%
        book.setStep(4, STEP, 2001);
        book.setStep(4, STEP, 100);
        assertEq(book.mmOf(4), 100);
        m.kind = MarketRegistry.Kind.Spot;
        m.refSource = MarketRegistry.RefSource.Chainlink;
        m.feed = address(0xfeed);
        m.asset = address(0xc9f9);
        m.coreIndex = 0;
        m.maxLeverageX10 = 0;
        m.netCap = 0;
        registry.setMarket(5, m);
        vm.expectRevert(TicketBook.BadMarket.selector); // spot markets have no buckets
        book.setStep(5, STEP, 0);
        vm.stopPrank();
        vm.expectRevert(TicketBook.BadMarket.selector); // no grid
        book.liquidate(5, true, 1);
        vm.expectRevert(TicketBook.NotOwner.selector);
        book.setStep(TICKET, 1, 0);
    }

    function test_a_liquidation_records_its_price_and_funding() public {
        FundingStub stub = new FundingStub();
        vm.prank(owner);
        book.setFundingSource(IFundingSource(address(stub)));
        vm.prank(owner);
        vm.expectRevert(TicketBook.AlreadySet.selector);
        book.setFundingSource(IFundingSource(address(stub)));
        _price(54_000);
        book.liquidate(TICKET, true, 180);
        TicketBook.Liquidation memory l = book.liquidation(TICKET, true, 180, 0);
        assertEq(l.px, 54_000e6);
        assertEq(l.paidLong, 11);
        assertEq(l.paidShort, 22);
        assertEq(book.liquidation(TICKET, true, 180, 1).px, 0, "the next generation is alive");
    }
}

contract FundingStub {
    function paid(uint32) external pure returns (uint128[2] memory p) {
        p[0] = 11;
        p[1] = 22;
    }
}

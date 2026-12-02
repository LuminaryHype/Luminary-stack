// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IPrintRegistry} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {MockAggregator} from "../mocks/MockAggregator.sol";
import {Recorder} from "./PoolV2.t.sol";

/// Sealed spot calls in PoolV2 with recording verifiers: the order of every public input, the call lifecycle, sharded
/// settlement and reclaims. Real proofs: PoolV2CallFlow.t.sol.
contract PoolV2CallsTest is Test {
    PoolV2 pool;
    MarketRegistry registry;
    PrintRegistry prints;
    Recorder orderV;
    Recorder clearV;
    Recorder reclaimV;
    MockAggregator assetFeed;
    MockAggregator quoteFeed;
    address owner = makeAddr("timelock");
    address guardian = makeAddr("safe");
    address operator = makeAddr("operator");
    address relayer = makeAddr("relayer");
    address asset = makeAddr("ueth");
    address quote = makeAddr("usdc");
    uint32 constant SPOT = 1;
    uint256 constant SHARD = 64;
    bytes32 constant FEE_OWNER = bytes32(uint256(424242));
    uint64 callTime;
    uint256 nonce;

    function setUp() public {
        vm.warp(1_000_000);
        registry = new MarketRegistry(owner, guardian);
        prints = new PrintRegistry();
        orderV = new Recorder();
        clearV = new Recorder();
        reclaimV = new Recorder();
        pool = new PoolV2(
            owner,
            PoolV2.Verifiers(new Recorder(), new Recorder(), new Recorder(), orderV, clearV, reclaimV),
            registry,
            IPrintRegistry(address(prints))
        );
        prints.setWriter(address(pool));
        assetFeed = new MockAggregator("UETH / USD", address(this), 250e8);
        quoteFeed = new MockAggregator("USDC / USD", address(this), 1e8);
        vm.startPrank(owner);
        registry.setMarket(SPOT, _spot());
        pool.setQuote(quote, address(quoteFeed), 1, 1 hours);
        pool.setScheduler(operator, true);
        pool.setFee(FEE_OWNER, 5);
        pool.setMinLock(asset, 1000);
        pool.setMinLock(quote, 2000);
        pool.setGuardian(guardian);
        vm.stopPrank();
        callTime = uint64(block.timestamp + 300);
    }

    function _spot() internal view returns (MarketRegistry.Market memory m) {
        m.kind = MarketRegistry.Kind.Spot;
        m.refSource = MarketRegistry.RefSource.Chainlink;
        m.asset = asset;
        m.quote = quote;
        m.feed = address(assetFeed);
        m.unit = 1e12;
        m.bandBps = 500;
        m.maxAge = 1 hours;
        m.callInterval = 300;
        m.listed = true;
    }

    function _schedule() internal returns (uint256 id) {
        vm.prank(operator);
        id = pool.schedule(SPOT, callTime);
    }

    function _placement(uint256 fee) internal returns (PoolV2.Placement memory p) {
        nonce++;
        p.root = pool.EMPTY_ROOT();
        p.nullifier = bytes32(1000 + nonce);
        p.change = bytes32(2000 + nonce);
        p.commitment = bytes32(3000 + nonce);
        if (fee != 0) {
            p.fee = fee;
            p.relayer = relayer;
            p.feeNullifier = bytes32(4000 + nonce);
            p.feeChange = bytes32(5000 + nonce);
        }
    }

    function _place(uint256 id, uint256 count) internal {
        for (uint256 i; i < count; i++) {
            pool.placeOrder(id, _placement(0), "", "sealed");
        }
    }

    function _pinned(uint256 orders) internal returns (uint256 id) {
        id = _schedule();
        _place(id, orders);
        vm.warp(callTime);
        pool.pin(id);
    }

    /// A batch for `orders` live slots: every live slot gets a fill and a residual, nothing rolls.
    function _batch(uint256 orders) internal pure returns (PoolV2.Batch memory b) {
        uint256 count = orders == 0 ? 1 : (orders + SHARD - 1) / SHARD;
        b.pStar = 245e6;
        b.crossedQty = 3e6;
        b.feeNote = bytes32(uint256(777));
        b.shards = new PoolV2.Shard[](count);
        for (uint256 k; k < count; k++) {
            b.shards[k].stateOut = bytes32(uint256(9000 + k));
            for (uint256 j; j < SHARD && k * SHARD + j < orders; j++) {
                b.shards[k].fills[j] = bytes32(uint256(10_000 + k * SHARD + j));
                b.shards[k].residuals[j] = bytes32(uint256(20_000 + k * SHARD + j));
            }
        }
    }

    function _proofs(uint256 n) internal pure returns (bytes[] memory p) {
        p = new bytes[](n);
    }

    // --- schedule ------------------------------------------------------------

    function test_schedule_rules() public {
        vm.expectRevert(PoolV2.NotScheduler.selector);
        pool.schedule(SPOT, callTime);

        vm.startPrank(operator);
        vm.expectRevert(PoolV2.BadCall.selector);
        pool.schedule(SPOT, uint64(block.timestamp)); // not in the future
        vm.expectRevert(MarketRegistry.UnknownMarket.selector);
        pool.schedule(99, callTime);
        vm.stopPrank();

        // a market whose quote has no feed set
        MarketRegistry.Market memory m = _spot();
        m.quote = makeAddr("dai");
        vm.prank(owner);
        registry.setMarket(2, m);
        vm.prank(operator);
        vm.expectRevert(PoolV2.BadCall.selector);
        pool.schedule(2, callTime);

        // a halted market
        vm.prank(guardian);
        registry.haltMarket(SPOT);
        vm.prank(operator);
        vm.expectRevert(PoolV2.MarketNotListed.selector);
        pool.schedule(SPOT, callTime);
    }

    function test_schedule_takes_the_market_and_the_fee() public {
        uint256 id = _schedule();
        PoolV2.Call memory c = pool.calls(id);
        assertEq(c.market, SPOT);
        assertEq(c.asset, asset);
        assertEq(c.quote, quote);
        assertEq(c.bandBps, 500);
        assertEq(c.feeBps, 5);
        assertEq(c.callTime, callTime);
        assertEq(pool.callCount(), 1);
    }

    // --- placeOrder ----------------------------------------------------------

    function test_place_checks_the_order_in_circuit_order() public {
        uint256 id = _schedule();
        PoolV2.Placement memory p = _placement(0.001 ether);
        vm.deal(address(pool), 1 ether);
        pool.placeOrder(id, p, "", "sealed");

        assertEq(orderV.count(), 15);
        assertEq(orderV.input(0), p.root);
        assertEq(orderV.input(1), p.nullifier);
        assertEq(orderV.input(2), p.feeNullifier);
        assertEq(orderV.input(3), p.change);
        assertEq(orderV.input(4), p.feeChange);
        assertEq(orderV.input(5), bytes32(uint256(uint160(asset))));
        assertEq(orderV.input(6), bytes32(uint256(1e12)));
        assertEq(orderV.input(7), bytes32(uint256(uint160(quote))));
        assertEq(orderV.input(8), bytes32(uint256(1)));
        assertEq(orderV.input(9), p.commitment);
        assertEq(orderV.input(10), bytes32(p.fee));
        assertEq(orderV.input(11), pool.placementContext(id, relayer, p.fee, keccak256("sealed")));
        assertEq(orderV.input(12), bytes32(0));
        assertEq(orderV.input(13), bytes32(uint256(1000)));
        assertEq(orderV.input(14), bytes32(uint256(2000)));

        assertTrue(pool.spent(p.nullifier) && pool.spent(p.feeNullifier));
        assertEq(relayer.balance, 0.001 ether);
        assertEq(pool.commitmentCount(), 2); // change and fee change
        assertEq(pool.orderList(id)[0], p.commitment);
        assertEq(pool.calls(id).live, 1);
    }

    function test_place_rules() public {
        uint256 id = _schedule();
        PoolV2.Placement memory p = _placement(0);

        p.feeNullifier = bytes32(uint256(1)); // a fee note without a fee
        vm.expectRevert(PoolV2.BadFee.selector);
        pool.placeOrder(id, p, "", "");
        p.feeNullifier = 0;

        p.root = bytes32(uint256(5));
        vm.expectRevert(PoolV2.UnknownRoot.selector);
        pool.placeOrder(id, p, "", "");
        p.root = pool.EMPTY_ROOT();

        p.commitment = 0;
        vm.expectRevert(PoolV2.BadCount.selector);
        pool.placeOrder(id, p, "", "");
        p.commitment = bytes32(uint256(77));

        orderV.setAccept(false);
        vm.expectRevert(PoolV2.InvalidProof.selector);
        pool.placeOrder(id, p, "", "");
        orderV.setAccept(true);

        pool.placeOrder(id, p, "", "");
        p.commitment = bytes32(uint256(78));
        vm.expectRevert(PoolV2.NoteSpent.selector); // the same note twice
        pool.placeOrder(id, p, "", "");

        vm.warp(callTime);
        PoolV2.Placement memory late = _placement(0);
        vm.expectRevert(PoolV2.NotCollecting.selector);
        pool.placeOrder(id, late, "", "");
    }

    function test_pause_and_halt_stop_orders() public {
        uint256 id = _schedule();
        vm.prank(guardian);
        pool.pauseEntries();
        PoolV2.Placement memory p = _placement(0);
        vm.expectRevert(PoolV2.IsPaused.selector);
        pool.placeOrder(id, p, "", "");
        vm.prank(owner);
        pool.resumeEntries();

        vm.prank(guardian);
        registry.haltMarket(SPOT);
        vm.expectRevert(PoolV2.MarketNotListed.selector);
        pool.placeOrder(id, p, "", "");
    }

    function test_a_call_holds_256_orders() public {
        uint256 id = _schedule();
        _place(id, 256);
        PoolV2.Placement memory p = _placement(0);
        vm.expectRevert(PoolV2.CallFull.selector);
        pool.placeOrder(id, p, "", "");
    }

    /// HyperEVM's pool caps calls at 192 orders (3 shards: a 4-shard settlement is over its 30M big blocks). The cap is
    /// taken when a call is scheduled: a call already collecting keeps its own.
    function test_a_capped_pool_takes_192_and_scheduled_calls_keep_their_cap() public {
        uint256 open = _schedule(); // scheduled at 256
        vm.prank(owner);
        pool.setMaxOrders(192);
        assertEq(pool.maxOrders(), 192);
        uint256 id = _schedule();
        assertEq(pool.calls(id).maxOrders, 192);
        _place(id, 192);
        PoolV2.Placement memory p = _placement(0);
        vm.expectRevert(PoolV2.CallFull.selector);
        pool.placeOrder(id, p, "", "");
        _place(open, 193); // the earlier call still takes up to 256
        assertEq(pool.calls(open).live, 193);
    }

    function test_the_order_cap_is_the_owners_and_within_a_call_of_4_shards() public {
        vm.startPrank(owner);
        vm.expectRevert(PoolV2.BadCount.selector);
        pool.setMaxOrders(0);
        vm.expectRevert(PoolV2.BadCount.selector);
        pool.setMaxOrders(257);
        pool.setMaxOrders(256);
        vm.stopPrank();
        vm.prank(guardian);
        vm.expectRevert(PoolV2.NotOwner.selector);
        pool.setMaxOrders(192);
    }

    // --- pin -----------------------------------------------------------------

    function test_pin_rules() public {
        uint256 id = _schedule();
        _place(id, 1);
        vm.expectRevert(PoolV2.TooEarly.selector);
        pool.pin(id);
        vm.warp(callTime);
        pool.pin(id);
        PoolV2.Call memory c = pool.calls(id);
        assertEq(c.refUsd, 250e6);
        assertEq(c.quoteUsd, 1e6);
        assertFalse(c.voided);
        vm.expectRevert(PoolV2.Voided.selector);
        pool.pin(id);
    }

    function test_pin_voids_without_orders_with_stale_prices_or_halted() public {
        uint256 empty = _schedule();
        vm.warp(callTime);
        pool.pin(empty);
        assertTrue(pool.calls(empty).voided);

        callTime = uint64(block.timestamp + 300);
        uint256 stale = _schedule();
        _place(stale, 1);
        vm.warp(callTime + 2 hours); // both feeds are older than their maxAge
        pool.pin(stale);
        assertTrue(pool.calls(stale).voided);

        assetFeed.push(250e8);
        quoteFeed.push(1e8);
        callTime = uint64(block.timestamp + 300);
        uint256 halted = _schedule();
        _place(halted, 1);
        vm.prank(guardian);
        registry.haltMarket(SPOT);
        vm.warp(callTime);
        pool.pin(halted);
        assertTrue(pool.calls(halted).voided);
    }

    function test_pin_voids_below_the_minimum_participants_or_above_a_provable_price() public {
        MarketRegistry.Market memory m = _spot();
        m.minParticipants = 3;
        vm.prank(owner);
        registry.setMarket(SPOT, m);
        uint256 few = _schedule();
        _place(few, 2);
        uint256 high = _schedule();
        _place(high, 3);
        vm.warp(callTime);
        pool.pin(few);
        assertTrue(pool.calls(few).voided);
        assetFeed.push(int256(uint256(1 << 48)) * 100); // $2^48 / 1e6: past circuits_v2 MAX_PRICE
        pool.pin(high);
        assertTrue(pool.calls(high).voided);
    }

    // --- settleBatch ---------------------------------------------------------

    function test_settle_checks_each_shard_in_circuit_order() public {
        uint256 id = _pinned(70); // 2 shards: slots 0–63 and 64–69
        PoolV2.Batch memory b = _batch(70);
        pool.settleBatch(id, b, _proofs(2), 0, "notes");

        // the recorder holds the last shard's inputs
        assertEq(clearV.count(), 16 + 4 * SHARD);
        assertEq(clearV.input(0), bytes32(uint256(uint160(asset))));
        assertEq(clearV.input(1), bytes32(uint256(1e12)));
        assertEq(clearV.input(2), bytes32(uint256(uint160(quote))));
        assertEq(clearV.input(3), bytes32(uint256(1)));
        assertEq(clearV.input(4), bytes32(uint256(250e6)));
        assertEq(clearV.input(5), bytes32(uint256(500)));
        assertEq(clearV.input(6), bytes32(uint256(1e6)));
        assertEq(clearV.input(7), bytes32(uint256(5)));
        assertEq(clearV.input(8), bytes32(uint256(245e6)));
        assertEq(clearV.input(9), bytes32(uint256(3e6)));
        bytes32[] memory list = pool.orderList(id);
        assertEq(clearV.input(10), list[64]); // shard 1 starts at slot 64
        assertEq(clearV.input(15), list[69]);
        assertEq(clearV.input(16), bytes32(0)); // past the call's last slot
        assertEq(clearV.input(10 + SHARD), b.shards[1].fills[0]);
        assertEq(clearV.input(10 + 2 * SHARD + 5), b.shards[1].residuals[5]);
        assertEq(clearV.input(10 + 4 * SHARD), FEE_OWNER);
        assertEq(clearV.input(11 + 4 * SHARD), b.feeNote); // the last shard carries the fee note
        assertEq(clearV.input(12 + 4 * SHARD), bytes32(0));
        assertEq(clearV.input(13 + 4 * SHARD), b.shards[0].stateOut); // it opens the state shard 0 closed
        assertEq(clearV.input(14 + 4 * SHARD), b.shards[1].stateOut);
        assertEq(clearV.input(15 + 4 * SHARD), bytes32(uint256(1))); // last
    }

    function test_a_one_shard_call_opens_from_zero_and_is_last() public {
        uint256 id = _pinned(10);
        pool.settleBatch(id, _batch(10), _proofs(1), 0, "");
        assertEq(clearV.input(13 + 4 * SHARD), bytes32(0)); // first shard: state_in = 0
        assertEq(clearV.input(15 + 4 * SHARD), bytes32(uint256(1))); // and the last
    }

    function test_settle_applies_every_output_once_all_shards_verify() public {
        uint256 id = _pinned(70);
        uint256 before = pool.commitmentCount();
        PoolV2.Batch memory b = _batch(70);
        pool.settleBatch(id, b, _proofs(2), 0, "notes");
        assertEq(pool.commitmentCount(), before + 2 * 70 + 1); // fill and residual per order, one fee note
        assertEq(pool.commitments(before), b.shards[0].fills[0]);
        assertEq(pool.commitments(before + 1), b.shards[0].residuals[0]);
        assertEq(pool.commitments(before + 2 * 64), b.shards[1].fills[0]);
        assertEq(pool.commitments(before + 2 * 70), b.feeNote);
        assertTrue(pool.calls(id).settled);
        assertEq(prints.count(), 1);
        assertEq(prints.get(0).pStar, 245e6);

        vm.expectRevert(PoolV2.AlreadySettled.selector);
        pool.settleBatch(id, b, _proofs(2), 0, "");
    }

    function test_a_failing_shard_applies_nothing() public {
        uint256 id = _pinned(70);
        uint256 before = pool.commitmentCount();
        clearV.setAccept(false);
        vm.expectRevert(PoolV2.InvalidProof.selector);
        pool.settleBatch(id, _batch(70), _proofs(2), 0, "");
        assertEq(pool.commitmentCount(), before);
        assertFalse(pool.calls(id).settled);
    }

    function test_settle_needs_exactly_the_calls_shards() public {
        uint256 id = _pinned(70);
        PoolV2.Batch memory one = _batch(64);
        vm.expectRevert(PoolV2.BadCount.selector);
        pool.settleBatch(id, one, _proofs(1), 0, "");
        PoolV2.Batch memory b = _batch(70);
        vm.expectRevert(PoolV2.BadCount.selector);
        pool.settleBatch(id, b, _proofs(3), 0, "");
    }

    function test_settle_needs_a_pin() public {
        uint256 id = _schedule();
        _place(id, 1);
        vm.expectRevert(PoolV2.NotPinned.selector);
        pool.settleBatch(id, _batch(1), _proofs(1), 0, "");
    }

    function test_rolled_orders_rest_in_the_next_call() public {
        uint256 same = _schedule(); // stops collecting at the same call time
        callTime = uint64(block.timestamp + 600);
        uint256 later = _schedule();
        callTime = uint64(block.timestamp + 300);
        uint256 id = _schedule();
        _place(id, 2);
        vm.warp(callTime);
        pool.pin(id);
        PoolV2.Batch memory b = _batch(2);
        b.roll = true;
        b.shards[0].rolls[1] = true;

        vm.expectRevert(PoolV2.BadCall.selector);
        pool.settleBatch(id, b, _proofs(1), same, "");

        pool.settleBatch(id, b, _proofs(1), later, "");
        assertEq(pool.orderList(later)[0], b.shards[0].residuals[1]);
        assertEq(pool.calls(later).live, 1);
        assertEq(clearV.input(12 + 4 * SHARD), bytes32(uint256(1)));
    }

    function test_only_a_scheduler_leaves_orders_out_and_they_stay_reclaimable() public {
        uint256 id = _pinned(3);
        PoolV2.Batch memory b = _batch(3);
        b.excluded = 1 << 1;
        b.shards[0].fills[1] = 0;
        b.shards[0].residuals[1] = 0;
        vm.expectRevert(PoolV2.NotScheduler.selector);
        pool.settleBatch(id, b, _proofs(1), 0, "");

        uint256 before = pool.commitmentCount();
        vm.prank(operator);
        pool.settleBatch(id, b, _proofs(1), 0, "");
        assertEq(clearV.input(11), bytes32(0)); // slot 1 proves as empty
        assertEq(pool.commitmentCount(), before + 2 * 2 + 1);

        pool.reclaim(id, 1, bytes32(uint256(55)), bytes32(uint256(56)), "");
        vm.expectRevert(PoolV2.NotCollecting.selector); // slot 0 settled
        pool.reclaim(id, 0, bytes32(uint256(57)), bytes32(uint256(58)), "");
    }

    // --- abandon and reclaim -------------------------------------------------

    function test_cancel_frees_the_slot_for_the_next_order() public {
        uint256 id = _schedule();
        _place(id, 2);
        bytes32 c0 = pool.orderList(id)[0];
        pool.reclaim(id, 0, bytes32(uint256(55)), bytes32(uint256(56)), "");
        assertEq(reclaimV.count(), 7);
        assertEq(reclaimV.input(0), bytes32(uint256(uint160(asset))));
        assertEq(reclaimV.input(1), bytes32(uint256(1e12)));
        assertEq(reclaimV.input(2), bytes32(uint256(uint160(quote))));
        assertEq(reclaimV.input(3), bytes32(uint256(1)));
        assertEq(reclaimV.input(4), c0);
        assertEq(reclaimV.input(5), bytes32(uint256(55)));
        assertEq(reclaimV.input(6), bytes32(uint256(56)));
        assertEq(pool.orderList(id)[0], bytes32(0));
        assertEq(pool.calls(id).live, 1);

        vm.expectRevert(PoolV2.NoteSpent.selector);
        pool.reclaim(id, 1, bytes32(uint256(55)), bytes32(uint256(57)), "");
        vm.expectRevert(PoolV2.BadCount.selector); // the cancelled slot holds no order
        pool.reclaim(id, 0, bytes32(uint256(58)), bytes32(uint256(59)), "");

        PoolV2.Placement memory p = _placement(0);
        pool.placeOrder(id, p, "", "");
        assertEq(pool.orderList(id)[0], p.commitment);
        assertEq(pool.orderList(id).length, 2);
    }

    function test_a_pinned_call_holds_its_orders_until_settled_or_abandoned() public {
        uint256 id = _pinned(2);
        vm.expectRevert(PoolV2.NotCollecting.selector);
        pool.reclaim(id, 0, bytes32(uint256(55)), bytes32(uint256(56)), "");
        vm.expectRevert(PoolV2.TooEarly.selector);
        pool.abandon(id);

        vm.warp(block.timestamp + pool.SETTLE_DEADLINE());
        pool.abandon(id);
        assertTrue(pool.calls(id).voided);
        pool.reclaim(id, 0, bytes32(uint256(55)), bytes32(uint256(56)), "");
        vm.expectRevert(PoolV2.Voided.selector);
        pool.settleBatch(id, _batch(2), _proofs(1), 0, "");
    }

    function test_reclaim_is_never_paused() public {
        uint256 id = _schedule();
        _place(id, 1);
        vm.prank(guardian);
        pool.pauseEntries();
        pool.reclaim(id, 0, bytes32(uint256(55)), bytes32(uint256(56)), "");
    }

    // --- owner ---------------------------------------------------------------

    function test_owner_settings() public {
        vm.startPrank(owner);
        vm.expectRevert(PoolV2.BadCall.selector); // a quote's unit is fixed
        pool.setQuote(quote, address(quoteFeed), 2, 1 hours);
        pool.setQuote(quote, address(assetFeed), 1, 2 hours); // its feed and staleness can change
        vm.expectRevert(PoolV2.BadFee.selector);
        pool.setFee(FEE_OWNER, 101);
        vm.expectRevert(PoolV2.BadAmount.selector);
        pool.setMinLock(asset, 1 << 64);
        vm.stopPrank();

        vm.startPrank(guardian);
        vm.expectRevert(PoolV2.NotOwner.selector);
        pool.setScheduler(guardian, true);
        vm.expectRevert(PoolV2.NotOwner.selector);
        pool.setFee(FEE_OWNER, 1);
        vm.stopPrank();
    }
}

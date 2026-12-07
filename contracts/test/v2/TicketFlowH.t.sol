// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPrintRegistry, IProofVerifier} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {CoreDesk} from "../../src/v2/CoreDesk.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {PositionDesk} from "../../src/v2/PositionDesk.sol";
import {RefReader} from "../../src/v2/RefReader.sol";
import {IFundingSource, TicketBook} from "../../src/v2/TicketBook.sol";
import {TicketDesk} from "../../src/v2/TicketDesk.sol";
import {HonkVerifier as TicketClearV2Honk} from "../../src/v2/verifiers-h/TicketClearV2VerifierH.sol";
import {HyperCoreSim} from "./CoreDesk.t.sol";
import {Recorder, Token} from "./PoolV2.t.sol";

/// Capped Tickets end to end on a simulated HyperCore, with real TicketClearProofs (circuits_v2/ticket.fixture.ts):
/// 70 orders rest in a call, the reference is pinned, one close's bucket is liquidated, the net goes to CoreDesk, HyperCore
/// fills it, the keeper confirms it by read-back, and the call settles through the real verifier. Orders are placed with
/// a recording order verifier (ticket_order has its own tests); only the settlement proofs are real.
contract TicketFlowHTest is HyperCoreSim {
    string constant DIR = "test/v2/fixtures/";
    uint32 constant TICKET = 3;
    address constant USDC = address(0x7e8);
    uint64 constant REF_RAW = 600_000; // $60,000 at szDecimals 5

    PoolV2 pool;
    MarketRegistry registry;
    RefReader ref;
    TicketBook book;
    CoreDesk desk;
    TicketDesk tickets;
    Recorder clearRecorder;
    Recorder claimRecorder;
    Recorder marginRecorder;
    PositionDesk positions;
    address keeper = makeAddr("keeper");
    string fx;
    uint256 id;

    function setUp() public {
        try vm.readFile(string.concat(DIR, "ticket.json")) returns (string memory s) {
            fx = s;
        } catch {}
        vm.warp(1_000_000);
        _install();
        _asset(BTC, BTC_SZ);
        _prices(BTC, REF_RAW, REF_RAW);

        registry = new MarketRegistry(address(this), address(this));
        MarketRegistry.Market memory m;
        m.kind = MarketRegistry.Kind.Ticket;
        m.refSource = MarketRegistry.RefSource.HyperCore;
        m.quote = USDC;
        m.coreIndex = BTC;
        m.unit = 1;
        m.bandBps = 100;
        m.maxAge = 60;
        m.callInterval = 300;
        m.maxLeverageX10 = 100;
        m.netCap = 100e6;
        m.listed = true;
        registry.setMarket(TICKET, m);

        Recorder any = new Recorder();
        pool = new PoolV2(address(this), PoolV2.Verifiers(any, any, any, any, any, any), registry, IPrintRegistry(address(new PrintRegistry())));
        pool.setQuote(USDC, address(0xfeed), 1, 1 hours);
        ref = new RefReader(registry, 100);
        book = new TicketBook(address(this), registry, ref);
        book.setStep(TICKET, 300e6, 0);
        deployCodeTo("PoolV2.t.sol:Token", "", USDC);
        desk = new CoreDesk(address(this), registry, USDC, 0, 0);
        clearRecorder = new Recorder();
    }

    /// Wires a TicketDesk with `clear` as its settlement verifier (the real one, or a recorder for rule tests).
    function _wire(IProofVerifier clear) internal {
        claimRecorder = new Recorder();
        marginRecorder = new Recorder();
        tickets = new TicketDesk(address(this), pool, ref, book, desk, TicketDesk.Verifiers(new Recorder(), clear, new Recorder()));
        positions = new PositionDesk(tickets, claimRecorder, marginRecorder);
        tickets.setPositions(address(positions));
        book.setFundingSource(IFundingSource(address(tickets)));
        pool.setModule(address(tickets), true);
        tickets.setScheduler(address(this), true);
        desk.setPool(address(tickets), true);
        desk.setKeeper(keeper);
        desk.setLimits(30, 30, 30 seconds, 100_000_000e6);
        _exists(address(desk), true);
        _position(address(desk), BTC, 0);
        _margin(address(desk), 10_000_000e6, 0);
    }

    function _placeAll() internal returns (uint64 callTime) {
        callTime = uint64(block.timestamp + 300);
        id = tickets.schedule(TICKET, callTime);
        for (uint256 i; i < 70; i++) {
            string memory k = string.concat(".orders[", vm.toString(i), "]");
            TicketDesk.Placement memory p;
            p.root = pool.EMPTY_ROOT();
            p.nullifier = bytes32(i + 1);
            p.commitment = vm.parseJsonBytes32(fx, string.concat(k, ".commitment"));
            p.close = vm.parseJsonBool(fx, string.concat(k, ".close"));
            p.side = vm.parseJsonBool(fx, string.concat(k, ".side"));
            p.bucket = uint128(vm.parseJsonUint(fx, string.concat(k, ".bucket")));
            if (!p.close) p.change = bytes32(i + 1000);
            tickets.placeOrder(id, p, "", "");
        }
    }

    function _shards() internal view returns (TicketDesk.Shard[] memory s) {
        s = new TicketDesk.Shard[](2);
        for (uint256 k; k < 2; k++) {
            string memory key = string.concat(".shards[", vm.toString(k), "]");
            bytes32[] memory fills = vm.parseJsonBytes32Array(fx, string.concat(key, ".fills"));
            bytes32[] memory residuals = vm.parseJsonBytes32Array(fx, string.concat(key, ".residuals"));
            bytes32[] memory tags = vm.parseJsonBytes32Array(fx, string.concat(key, ".newTags"));
            uint256[] memory gens = vm.parseJsonUintArray(fx, string.concat(key, ".newGens"));
            for (uint256 j; j < 64; j++) {
                s[k].fills[j] = fills[j];
                s[k].residuals[j] = residuals[j];
                s[k].newTags[j] = uint256(tags[j]);
                s[k].newGens[j] = uint32(gens[j]);
            }
            s[k].stateOut = vm.parseJsonBytes32(fx, string.concat(key, ".stateOut"));
        }
    }

    function _proofs() internal view returns (bytes[] memory p) {
        p = new bytes[](2);
        p[0] = vm.readFileBinary(string.concat(DIR, "ticket_s0/proof"));
        p[1] = vm.readFileBinary(string.concat(DIR, "ticket_s1/proof"));
    }

    /// Place, pin, liquidate the dead close's bucket, hedge, deliver the order on HyperCore, confirm.
    function _hedged() internal {
        uint64 callTime = _placeAll();
        vm.warp(callTime);
        tickets.pin(id);
        assertEq(tickets.calls(id).refPx, 60_000e6);

        _prices(BTC, 531_000, 531_000); // a dip to $53,100 reaches the long bucket 177
        book.liquidate(TICKET, true, 177);
        _prices(BTC, REF_RAW, REF_RAW);

        int256 net = vm.parseInt(vm.parseJsonString(fx, ".net"));
        tickets.hedge(id, net, uint64(60_180e6)); // 30 bps above the reference
        _deliver(0, 100);
        vm.warp(block.timestamp + 30);
        vm.prank(keeper);
        desk.confirm(0, int256(vm.parseJsonUint(fx, ".filledAbs")), uint64(vm.parseJsonUint(fx, ".avgPx")));
    }

    function test_a_ticket_call_settles_end_to_end_with_real_proofs() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _wire(IProofVerifier(address(new TicketClearV2Honk())));
        _hedged();

        uint256 before = pool.commitmentCount();
        TicketDesk.Shard[] memory s = _shards();
        (uint256 payouts, uint256 released) = _cash();
        assertGt(payouts, released, "the fixture's tickets won");
        Token(USDC).mint(address(pool), 1_000_000e6); // stands for the deposits behind the margin notes
        Token(USDC).mint(address(desk), payouts - released);

        vm.expectRevert(TicketDesk.BufferShort.selector); // the winners cannot be paid before the buffer holds it
        tickets.settle(id, s, _proofs(), payouts, released, "");
        vm.prank(keeper);
        desk.refill(address(tickets), payouts - released);

        uint256 gas = gasleft();
        tickets.settle(id, s, _proofs(), payouts, released, "");
        emit log_named_uint("settle gas, 70 ticket orders", gas - gasleft());
        assertTrue(tickets.calls(id).settled);

        uint256 outputs;
        for (uint256 k; k < 2; k++) {
            for (uint256 j; j < 64; j++) {
                if (s[k].fills[j] != 0) outputs++;
                if (s[k].residuals[j] != 0) outputs++;
            }
        }
        assertEq(pool.commitmentCount(), before + outputs, "every non-empty output lands once");
        assertEq(s[1].fills[5], bytes32(0), "the dead close trades nothing");
        assertTrue(s[1].residuals[5] != 0, "and gets its position back, to claim the remainder");
        assertEq(desk.expectedSzi(BTC), int64(int256(vm.parseJsonUint(fx, ".filledAbs") / 10)), "the hedge is the confirmed fill");
        assertEq(Token(USDC).balanceOf(address(pool)), 1_000_000e6 + payouts - released, "the pool gained exactly what the winners were paid beyond the freed margin");
        assertEq(Token(USDC).balanceOf(address(tickets)), 0);
    }

    function _cash() internal view returns (uint256 payouts, uint256 released) {
        payouts = vm.parseUint(vm.parseJsonString(fx, ".payouts"));
        released = vm.parseUint(vm.parseJsonString(fx, ".released"));
    }

    function test_the_proof_fixes_the_cash() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _wire(IProofVerifier(address(new TicketClearV2Honk())));
        _hedged();
        (uint256 payouts, uint256 released) = _cash();
        Token(USDC).mint(address(tickets), 1_000_000e6);
        vm.expectRevert(); // claiming the winners won less than they did
        tickets.settle(id, _shards(), _proofs(), payouts - 1, released, "");
        vm.expectRevert(); // or that more margin was freed
        tickets.settle(id, _shards(), _proofs(), payouts, released + 1, "");
        tickets.settle(id, _shards(), _proofs(), payouts, released, "");
    }

    function test_losers_margin_becomes_surplus_only_the_hedge_can_take() public {
        _wire(IProofVerifier(address(clearRecorder)));
        uint64 callTime = uint64(block.timestamp + 300);
        id = tickets.schedule(TICKET, callTime);
        TicketDesk.Placement memory p;
        p.root = pool.EMPTY_ROOT();
        p.nullifier = bytes32(uint256(1));
        p.change = bytes32(uint256(2));
        p.commitment = bytes32(uint256(3));
        tickets.placeOrder(id, p, "", "");
        vm.warp(callTime);
        tickets.pin(id);
        tickets.hedge(id, 0, 0);
        Token(USDC).mint(address(pool), 10_000e6);
        TicketDesk.Shard[] memory s = new TicketDesk.Shard[](1);
        tickets.settle(id, s, new bytes[](1), 1_000e6, 4_000e6, ""); // the recorder accepts: $3,000 of losers' margin
        assertEq(tickets.surplus(USDC), 3_000e6);

        vm.prank(makeAddr("anyone"));
        vm.expectRevert(TicketDesk.NotScheduler.selector);
        tickets.releaseSurplus(USDC, 1);
        vm.expectRevert(TicketDesk.OverSurplus.selector);
        tickets.releaseSurplus(USDC, 3_000e6 + 1);
        tickets.releaseSurplus(USDC, 3_000e6);
        assertEq(Token(USDC).balanceOf(address(desk)), 3_000e6, "to CoreDesk, nowhere else");
        assertEq(Token(USDC).balanceOf(address(pool)), 7_000e6);
    }

    function test_funding_accrues_hourly_within_the_cap() public {
        _wire(IProofVerifier(address(clearRecorder)));
        address funding = makeAddr("funding");
        tickets.setFundingKeeper(funding);
        vm.expectRevert(TicketDesk.NotFundingKeeper.selector);
        tickets.accrue(TICKET, 100);

        vm.startPrank(funding);
        tickets.accrue(TICKET, 125); // 0.0125% an hour at $60,000: longs pay $7.50 per BTC
        assertEq(tickets.paid(TICKET)[0], 7_500_000);
        vm.expectRevert(TicketDesk.TooEarly.selector);
        tickets.accrue(TICKET, -50);
        vm.warp(block.timestamp + 1 hours);
        tickets.accrue(TICKET, -50); // shorts pay $3
        assertEq(tickets.paid(TICKET)[1], 3_000_000);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(TicketDesk.BadRate.selector);
        tickets.accrue(TICKET, 40_001); // above HyperCore's 4% an hour
        vm.stopPrank();
    }

    function test_real_shards_refuse_a_changed_fill_or_net() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _wire(IProofVerifier(address(new TicketClearV2Honk())));
        _hedged();
        TicketDesk.Shard[] memory s = _shards();
        bytes32 f = s[0].fills[0];
        s[0].fills[0] = bytes32(uint256(f) ^ 1);
        (uint256 payouts, uint256 released) = _cash();
        vm.expectRevert();
        tickets.settle(id, s, _proofs(), payouts, released, "");
        s[0].fills[0] = f;
        uint256 j;
        while (s[0].newTags[j] == 0) j++; // the first slot that opens a ticket
        s[0].newGens[j] = 1; // a generation that is not current
        vm.expectRevert(TicketDesk.BadGeneration.selector);
        tickets.settle(id, s, _proofs(), payouts, released, "");
    }

    function test_settlement_waits_for_coredesk() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _wire(IProofVerifier(address(clearRecorder)));
        uint64 callTime = _placeAll();
        vm.warp(callTime);
        tickets.pin(id);
        vm.expectRevert(TicketDesk.NotHedged.selector);
        tickets.settle(id, _shards(), _proofs(), 0, 0, "");
        tickets.hedge(id, vm.parseInt(vm.parseJsonString(fx, ".net")), uint64(60_180e6));
        vm.expectRevert(TicketDesk.IntentOpen.selector);
        tickets.settle(id, _shards(), _proofs(), 0, 0, "");
        vm.expectRevert(TicketDesk.AlreadyHedged.selector);
        tickets.hedge(id, 0, 0);
    }

    function test_closes_are_exits_and_dead_tickets_cannot_close() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _wire(IProofVerifier(address(clearRecorder)));
        uint64 callTime = uint64(block.timestamp + 300);
        id = tickets.schedule(TICKET, callTime);
        pool.setGuardian(address(this));
        pool.pauseEntries();

        TicketDesk.Placement memory p;
        p.root = pool.EMPTY_ROOT();
        p.nullifier = bytes32(uint256(1));
        p.change = bytes32(uint256(2));
        p.commitment = bytes32(uint256(3));
        vm.expectRevert(TicketDesk.IsPaused.selector); // an open is an entry
        tickets.placeOrder(id, p, "", "");

        p.close = true;
        p.change = 0;
        p.side = true;
        p.bucket = 177;
        tickets.placeOrder(id, p, "", ""); // a close is an exit
        assertTrue(pool.spent(bytes32(uint256(1))));

        _prices(BTC, 531_000, 531_000);
        book.liquidate(TICKET, true, 177);
        p.nullifier = bytes32(uint256(4));
        p.commitment = bytes32(uint256(5));
        vm.expectRevert(TicketDesk.Liquidated.selector);
        tickets.placeOrder(id, p, "", "");
    }

    function test_a_liquidated_position_claims_its_remainder() public {
        _wire(IProofVerifier(address(clearRecorder)));
        tickets.setFundingKeeper(address(this));
        tickets.accrue(TICKET, 100); // longs have paid $6 per BTC
        _prices(BTC, 531_000, 531_000);
        book.liquidate(TICKET, true, 177);

        PositionDesk.Claim memory k;
        k.root = pool.EMPTY_ROOT();
        k.nullifier = bytes32(uint256(7));
        k.payoutNote = bytes32(uint256(8));
        k.side = true;
        k.bucket = 177;
        k.gen = 1; // not liquidated
        vm.expectRevert(PositionDesk.NotLiquidated.selector);
        positions.claim(TICKET, k, "");

        k.gen = 0;
        k.payout = 10e6;
        k.released = 1_000e6;
        Token(USDC).mint(address(pool), 1_000e6);
        positions.claim(TICKET, k, "");
        assertEq(claimRecorder.count(), 14);
        assertEq(claimRecorder.input(9), bytes32(uint256(53_100e6)), "valued at the recorded liquidation price");
        assertEq(claimRecorder.input(10), bytes32(uint256(6e6)), "with the funding then");
        assertEq(claimRecorder.input(12), bytes32(uint256(10e6)));
        assertEq(tickets.surplus(USDC), 990e6, "the rest of the margin went with the hedge's loss");
        assertTrue(pool.spent(bytes32(uint256(7))));
        vm.expectRevert(PoolV2.NoteSpent.selector);
        positions.claim(TICKET, k, "");
    }

    function test_margin_moves_between_a_note_and_a_position() public {
        _wire(IProofVerifier(address(clearRecorder)));
        PositionDesk.Margin memory g;
        g.root = pool.EMPTY_ROOT();
        g.nullifier = bytes32(uint256(1));
        g.marginNullifier = bytes32(uint256(2));
        g.newPosition = bytes32(uint256(3));
        g.marginOut = bytes32(uint256(4));
        g.add = true;
        g.side = true;
        g.oldBucket = 177;
        g.newBucket = 170;
        g.refPx = 60_000e6 + 60e6; // 0.1% off the live price: accepted
        uint256 before = pool.commitmentCount();
        positions.adjustMargin(TICKET, g, "");
        assertEq(marginRecorder.count(), 21);
        assertEq(marginRecorder.input(14), bytes32(uint256(60_060e6)));
        assertEq(marginRecorder.input(15), bytes32(uint256(300e6)), "the grid");
        assertEq(marginRecorder.input(16), bytes32(uint256(0)), "a ticket market: no maintenance");
        assertTrue(pool.spent(bytes32(uint256(1))) && pool.spent(bytes32(uint256(2))));
        assertEq(pool.commitmentCount(), before + 2);

        g.nullifier = bytes32(uint256(5));
        g.marginNullifier = bytes32(uint256(6));
        g.refPx = 60_000e6 + 61e6; // past 0.1%
        vm.expectRevert(PositionDesk.BadPrice.selector);
        positions.adjustMargin(TICKET, g, "");

        g.refPx = 60_000e6;
        _prices(BTC, 531_000, 531_000);
        book.liquidate(TICKET, true, 177);
        _prices(BTC, REF_RAW, REF_RAW);
        vm.expectRevert(PositionDesk.BadGeneration.selector); // its bucket was liquidated: claim it instead
        positions.adjustMargin(TICKET, g, "");
    }

    function test_perp_calls_carry_their_maintenance_margin() public {
        _wire(IProofVerifier(address(clearRecorder)));
        MarketRegistry.Market memory m = registry.market(TICKET);
        m.kind = MarketRegistry.Kind.Perp;
        m.maxLeverageX10 = 50;
        registry.setMarket(4, m);
        book.setStep(4, 300e6, 100); // 1% maintenance
        uint64 callTime = uint64(block.timestamp + 300);
        id = tickets.schedule(4, callTime);
        TicketDesk.Placement memory p;
        p.root = pool.EMPTY_ROOT();
        p.nullifier = bytes32(uint256(1));
        p.change = bytes32(uint256(2));
        p.commitment = bytes32(uint256(3));
        tickets.placeOrder(id, p, "", "");
        vm.warp(callTime);
        tickets.pin(id);
        tickets.hedge(id, 0, 0);
        tickets.settle(id, new TicketDesk.Shard[](1), new bytes[](1), 0, 0, "");
        assertEq(clearRecorder.count(), 18 + 6 * 64);
        assertEq(clearRecorder.input(0), bytes32(uint256(4)));
        assertEq(clearRecorder.input(5), bytes32(uint256(50)), "the perp market's leverage");
        assertEq(clearRecorder.input(6), bytes32(uint256(100)), "its maintenance margin");
    }

    function test_only_position_desk_uses_the_hook() public {
        _wire(IProofVerifier(address(clearRecorder)));
        vm.expectRevert(TicketDesk.NotPositions.selector);
        tickets.positionHook(new bytes32[](0), new bytes32[](0), TICKET, 0, 0);
        vm.expectRevert(TicketDesk.BadCall.selector);
        tickets.setPositions(address(this));
    }

    /// A ticket_order proof binds the sealed copies it was placed with (placementContext), so a proof seen in the mempool
    /// cannot be replayed with other sealed bytes.
    function test_an_order_proof_binds_its_sealed_copies() public {
        _wire(clearRecorder);
        uint256 id = tickets.schedule(TICKET, uint64(block.timestamp + 600));
        TicketDesk.Placement memory p;
        p.root = pool.EMPTY_ROOT();
        p.nullifier = bytes32(uint256(1));
        p.commitment = bytes32(uint256(7));
        p.change = bytes32(uint256(8));
        tickets.placeOrder(id, p, "", "sealed-a");
        Recorder r = Recorder(address(tickets.orderVerifier()));
        assertEq(r.count(), 14);
        assertEq(r.input(13), tickets.placementContext(id, keccak256("sealed-a")));
        assertTrue(r.input(13) != tickets.placementContext(id, keccak256("sealed-b")), "other sealed bytes, another context");
        assertTrue(r.input(13) != tickets.placementContext(id + 1, keccak256("sealed-a")), "another call, another context");
    }

    function test_only_the_module_touches_the_pool() public {
        vm.expectRevert(PoolV2.NotModule.selector);
        pool.spendFor(bytes32(uint256(1)));
        vm.expectRevert(PoolV2.NotModule.selector);
        pool.queueFor(bytes32(uint256(1)));
        _wire(IProofVerifier(address(clearRecorder)));
        vm.prank(makeAddr("anyone"));
        vm.expectRevert(PoolV2.NotOwner.selector);
        pool.setModule(address(this), true);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPrintRegistry, IProofVerifier} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {HyperCore} from "../../src/v2/HyperCore.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {OutcomeDesk} from "../../src/v2/OutcomeDesk.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {HonkVerifier as OutcomeCrossHonk} from "../../src/v2/verifiers/OutcomeCrossVerifier.sol";
import {HyperCoreSim, MockDepositWallet} from "./CoreDesk.t.sol";
import {Recorder, Token} from "./PoolV2.t.sol";

/// Outcome calls end to end with real OutcomeCrossProofs (circuits_v2/outcome.fixture.ts): 70 YES and NO buys and sells
/// clear at one YES price, the complete sets they create are split on HyperCore (action 17) from exactly the quote the
/// proof says, and a resolved market pays its shares out through claims. Orders, reclaims and claims use a recording
/// verifier (their circuits have their own Noir tests).
contract OutcomeFlowTest is HyperCoreSim {
    string constant DIR = "test/v2/fixtures/";
    uint32 constant MKT = 7;
    uint32 constant HIP4_OUTCOME = 5915;
    uint64 constant SHARE_WEI = 1e5; // a share in action 17 and in the spot balance precompile (mainnet, 6 Dec 2026)
    uint64 constant YES_TOKEN = 100_000_000 + 10 * uint64(HIP4_OUTCOME);
    uint64 constant NO_TOKEN = YES_TOKEN + 1;
    address constant USDC = address(0x7e8);
    address constant GUARDIAN = address(0xa11ce);
    address constant KEEPER = address(0xb0b);

    PoolV2 pool;
    MarketRegistry registry;
    OutcomeDesk desk;
    Recorder rec;
    MockDepositWallet wallet;
    string fx;
    uint256 id;

    function setUp() public {
        try vm.readFile(string.concat(DIR, "outcome.json")) returns (string memory s) {
            fx = s;
        } catch {}
        vm.warp(1_000_000);
        _install();
        registry = new MarketRegistry(address(this), address(this));
        MarketRegistry.Market memory m;
        m.kind = MarketRegistry.Kind.Outcome;
        m.refSource = MarketRegistry.RefSource.HyperCore;
        m.quote = USDC;
        m.asset = address(0x0dd5);
        m.unit = 1;
        m.bandBps = 100;
        m.maxAge = 60;
        m.callInterval = 300;
        m.listed = true;
        registry.setMarket(MKT, m);
        deployCodeTo("PoolV2.t.sol:Token", "", USDC);
        rec = new Recorder();
        pool = new PoolV2(address(this), PoolV2.Verifiers(rec, rec, rec, rec, rec, rec), registry, IPrintRegistry(address(new PrintRegistry())));
        pool.setQuote(USDC, address(0xfeed), 1, 1 hours);
        pool.setFee(bytes32(uint256(424242)), 5);
        wallet = new MockDepositWallet(USDC); // HyperCore's USDC link: what the desk bridges in lands here
        _set(HyperCore.TOKEN_INFO, abi.encode(uint64(0)), abi.encode(HyperCore.TokenInfo("USDC", new uint64[](0), 0, address(0), address(wallet), 8, 8, -2)));
    }

    /// The desk's HyperCore balances as the spot balance precompile reads them: USDC (8 decimals) and both sides' shares.
    function _core(uint64 usdcWei, uint64 yesWei, uint64 noWei) internal {
        _set(HyperCore.SPOT_BALANCE, abi.encode(address(desk), uint64(0)), abi.encode(HyperCore.SpotBalance(usdcWei, 0, 0)));
        _set(HyperCore.SPOT_BALANCE, abi.encode(address(desk), YES_TOKEN), abi.encode(HyperCore.SpotBalance(yesWei, 0, 0)));
        _set(HyperCore.SPOT_BALANCE, abi.encode(address(desk), NO_TOKEN), abi.encode(HyperCore.SpotBalance(noWei, 0, 0)));
    }

    function _wire(IProofVerifier cross) internal {
        desk = new OutcomeDesk(address(this), pool, USDC, OutcomeDesk.Verifiers(rec, cross, rec, rec));
        pool.setModule(address(desk), true);
        desk.setScheduler(address(this), true);
        desk.setFee(10);
        desk.setOutcome(MKT, HIP4_OUTCOME, SHARE_WEI, 10);
        desk.setRoles(GUARDIAN, KEEPER);
        desk.setCoreTokens(MKT, YES_TOKEN, NO_TOKEN);
        _core(1_000e8, 0, 0); // a $1,000 float
    }

    function _place(uint256 count, bytes32[] memory commitments) internal returns (uint64 callTime) {
        callTime = uint64(block.timestamp + 300);
        id = desk.schedule(MKT, callTime);
        for (uint256 i; i < count; i++) {
            OutcomeDesk.Placement memory p;
            p.root = pool.EMPTY_ROOT();
            p.nullifier = bytes32(uint256(keccak256(abi.encode(id, i, "n"))) >> 8);
            p.change = bytes32(uint256(keccak256(abi.encode(id, i, "c"))) >> 8);
            p.commitment = commitments.length > i ? commitments[i] : bytes32(i + 1);
            desk.placeOrder(id, p, "", "");
        }
    }

    function _fixture() internal view returns (OutcomeDesk.Clearing memory k, OutcomeDesk.Shard[] memory s, bytes[] memory proofs) {
        k.pStar = vm.parseJsonUint(fx, ".pStar");
        k.crossedQty = vm.parseJsonUint(fx, ".crossedQty");
        k.feeNote = vm.parseJsonBytes32(fx, ".feeNote");
        string[] memory raw = vm.parseJsonStringArray(fx, ".totals");
        for (uint256 i; i < 6; i++) {
            k.totals[i] = vm.parseUint(raw[i]);
        }
        s = new OutcomeDesk.Shard[](2);
        proofs = new bytes[](2);
        for (uint256 j; j < 2; j++) {
            string memory key = string.concat(".shards[", vm.toString(j), "]");
            bytes32[] memory fills = vm.parseJsonBytes32Array(fx, string.concat(key, ".fills"));
            bytes32[] memory residuals = vm.parseJsonBytes32Array(fx, string.concat(key, ".residuals"));
            for (uint256 i; i < 64; i++) {
                s[j].fills[i] = fills[i];
                s[j].residuals[i] = residuals[i];
            }
            s[j].stateOut = vm.parseJsonBytes32(fx, string.concat(key, ".stateOut"));
            proofs[j] = vm.readFileBinary(string.concat(DIR, "outcome_s", vm.toString(j), "/proof"));
        }
    }

    function _outcomeAction(uint8 op, uint64 wei_) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(1), uint24(17), abi.encode(op, uint32(0), HIP4_OUTCOME, wei_));
    }

    /// A one-shard call settled with the recording verifier: `t` as the proof's totals.
    function _settleRecorded(uint256[6] memory t) internal {
        _place(1, new bytes32[](0));
        vm.warp(block.timestamp + 300);
        desk.pin(id);
        OutcomeDesk.Clearing memory k;
        k.totals = t;
        desk.settle(id, k, new OutcomeDesk.Shard[](1), new bytes[](1), "");
    }

    function test_an_outcome_call_settles_with_real_proofs_and_splits_its_sets() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _wire(IProofVerifier(address(new OutcomeCrossHonk())));
        uint64 callTime = _place(70, vm.parseJsonBytes32Array(fx, ".commitments"));
        vm.warp(callTime);
        desk.pin(id);
        Token(USDC).mint(address(pool), 1_000e6); // the buyers' locks, in the pool since they placed
        (OutcomeDesk.Clearing memory k, OutcomeDesk.Shard[] memory s, bytes[] memory proofs) = _fixture();
        uint256 sets = vm.parseJsonUint(fx, ".sets");
        uint256 before = pool.commitmentCount();
        uint256 gas = gasleft();
        desk.settle(id, k, s, proofs, "");
        emit log_named_uint("settle gas, 70 outcome orders", gas - gasleft());

        assertEq(k.totals[4] - k.totals[5], sets * 1e6, "paid less received is exactly the sets");
        assertEq(wallet.lastFrom(), address(desk), "the desk bridged the sets' quote to HyperCore");
        assertEq(wallet.lastAmount(), sets * 1e6, "exactly the sets' quote, refilling the float the split spends");
        assertEq(wallet.lastDex(), type(uint32).max, "to its spot balance");
        assertEq(desk.outstanding(MKT, 0), sets, "YES shares behind notes");
        assertEq(desk.outstanding(MKT, 1), sets, "NO shares behind notes: one of each per set");
        assertEq(writer.data(writer.count() - 1), _outcomeAction(HyperCore.SPLIT_OUTCOME, uint64(sets * SHARE_WEI)), "split on HyperCore");
        assertGt(pool.commitmentCount(), before + 70, "fills, residuals and the fee note");
    }

    function test_real_shards_refuse_changed_totals_or_outputs() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _wire(IProofVerifier(address(new OutcomeCrossHonk())));
        uint64 callTime = _place(70, vm.parseJsonBytes32Array(fx, ".commitments"));
        vm.warp(callTime);
        desk.pin(id);
        Token(USDC).mint(address(pool), 1_000e6);
        (OutcomeDesk.Clearing memory k, OutcomeDesk.Shard[] memory s, bytes[] memory proofs) = _fixture();
        k.totals[4] += 1e6; // one more set paid for
        vm.expectRevert();
        desk.settle(id, k, s, proofs, "");
        (k, s, proofs) = _fixture();
        k.pStar += 1;
        vm.expectRevert();
        desk.settle(id, k, s, proofs, "");
        (k, s, proofs) = _fixture();
        s[1].fills[3] = bytes32(uint256(s[1].fills[3]) ^ 1);
        vm.expectRevert();
        desk.settle(id, k, s, proofs, "");
    }

    function test_merged_sets_pay_the_sellers_from_the_buffer() public {
        _wire(IProofVerifier(address(rec)));
        Token(USDC).mint(address(pool), 10e6);
        _settleRecorded([uint256(4), 0, 4, 0, 4e6, 0]); // 4 YES and 4 NO bought: 4 sets split
        assertEq(Token(USDC).balanceOf(address(desk)), 0, "the sets' quote went on to HyperCore");
        _place(1, new bytes32[](0));
        vm.warp(block.timestamp + 300);
        desk.pin(id);
        OutcomeDesk.Clearing memory k;
        k.totals = [uint256(0), 3, 0, 3, 0, 3e6]; // 3 YES and 3 NO sold: 3 sets merged, $3 to the sellers
        _core(1_000e8, 4 * SHARE_WEI, 2 * SHARE_WEI); // a split not delivered in full: too few NO shares
        vm.expectRevert(OutcomeDesk.SharesShort.selector);
        desk.settle(id, k, new OutcomeDesk.Shard[](1), new bytes[](1), "");
        _core(1_000e8, 4 * SHARE_WEI, 4 * SHARE_WEI);
        vm.expectRevert(OutcomeDesk.BufferShort.selector); // the merge's USDC lands on HyperCore, the sellers are paid here
        desk.settle(id, k, new OutcomeDesk.Shard[](1), new bytes[](1), "");
        Token(USDC).mint(address(desk), 3e6); // the keeper moved HyperCore USDC to the buffer (toEvm)
        uint256 inPool = Token(USDC).balanceOf(address(pool));
        desk.settle(id, k, new OutcomeDesk.Shard[](1), new bytes[](1), "");
        assertEq(Token(USDC).balanceOf(address(pool)), inPool + 3e6, "the sellers' quote came into the pool");
        assertEq(writer.data(writer.count() - 1), _outcomeAction(HyperCore.MERGE_OUTCOME, 3 * SHARE_WEI));
        assertEq(desk.outstanding(MKT, 0), 1);
        assertEq(desk.outstanding(MKT, 1), 1);
    }

    function test_a_resolved_market_pays_its_shares_after_the_delay() public {
        _wire(IProofVerifier(address(rec)));
        Token(USDC).mint(address(pool), 10e6);
        _settleRecorded([uint256(5), 0, 3, 0, 5 * 400_000 + 3 * 600_000, 0]); // 5 YES at $0.40, 3 NO at $0.60
        // HyperCore settles YES
        vm.expectRevert(OutcomeDesk.NotKeeper.selector);
        desk.proposeResolution(MKT, 1e6);
        vm.prank(KEEPER);
        desk.proposeResolution(MKT, 0); // a wrong fraction
        vm.expectRevert(OutcomeDesk.Resolving.selector);
        desk.schedule(MKT, uint64(block.timestamp + 300));
        vm.prank(GUARDIAN);
        desk.vetoResolution(MKT);
        vm.prank(KEEPER);
        desk.proposeResolution(MKT, 1e6);
        vm.expectRevert(OutcomeDesk.TooEarly.selector);
        desk.finalizeResolution(MKT);
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert(OutcomeDesk.BufferShort.selector);
        desk.finalizeResolution(MKT);
        Token(USDC).mint(address(desk), 5 * 999_000); // HyperCore paid 5 YES shares at $1 less its 10 bps fee
        uint256 inPool = Token(USDC).balanceOf(address(pool));
        desk.finalizeResolution(MKT);
        assertEq(Token(USDC).balanceOf(address(pool)), inPool + 5 * 999_000, "the whole liability moved into the pool");
        assertEq(desk.resolutions(MKT).pay[0], 999_000);
        assertEq(desk.resolutions(MKT).pay[1], 0);

        desk.claim(MKT, pool.EMPTY_ROOT(), bytes32(uint256(77)), bytes32(uint256(78)), "");
        assertTrue(pool.spent(bytes32(uint256(77))));
        assertEq(rec.input(6), bytes32(uint256(999_000)), "the claim proof binds what a YES share pays");
        bytes32 root = pool.EMPTY_ROOT();
        vm.expectRevert();
        desk.claim(MKT, root, bytes32(uint256(77)), bytes32(uint256(79)), ""); // spent once
    }

    function test_open_calls_hold_the_resolution_and_claims_wait_for_it() public {
        _wire(IProofVerifier(address(rec)));
        bytes32 root = pool.EMPTY_ROOT();
        vm.expectRevert(OutcomeDesk.NotResolved.selector);
        desk.claim(MKT, root, bytes32(uint256(1)), bytes32(uint256(2)), "");
        _place(1, new bytes32[](0));
        vm.warp(block.timestamp + 300);
        desk.pin(id); // pinned, never settled
        vm.prank(KEEPER);
        desk.proposeResolution(MKT, 1e6);
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert(OutcomeDesk.CallsOpen.selector);
        desk.finalizeResolution(MKT);
        desk.abandon(id);
        desk.finalizeResolution(MKT);
        desk.reclaim(id, 0, bytes32(uint256(5)), bytes32(uint256(6)), "");
        assertTrue(pool.spent(bytes32(uint256(5))), "an abandoned call's orders come back");
    }

    function test_a_proposed_resolution_voids_the_next_pin() public {
        _wire(IProofVerifier(address(rec)));
        _place(1, new bytes32[](0));
        vm.prank(KEEPER);
        desk.proposeResolution(MKT, 1e6);
        vm.warp(block.timestamp + 300);
        desk.pin(id);
        assertTrue(desk.calls(id).voided, "no call trades against a market being resolved");
        assertEq(desk.openCalls(MKT), 0);
    }

    function test_the_outcome_is_set_once_and_only_for_outcome_markets() public {
        _wire(IProofVerifier(address(rec)));
        vm.expectRevert(OutcomeDesk.AlreadySet.selector);
        desk.setOutcome(MKT, 1, SHARE_WEI, 10);
        vm.expectRevert(); // not a registry market
        desk.setOutcome(MKT + 1, 1, SHARE_WEI, 10);
        vm.prank(address(0xbad));
        vm.expectRevert(OutcomeDesk.NotOwner.selector);
        desk.setRoles(address(1), address(2));
    }

    function test_a_split_waits_for_a_float_that_covers_it() public {
        _wire(IProofVerifier(address(rec)));
        Token(USDC).mint(address(pool), 10e6);
        _core(3e8, 0, 0); // $3 on HyperCore: not enough for 4 sets
        _place(1, new bytes32[](0));
        vm.warp(block.timestamp + 300);
        desk.pin(id);
        OutcomeDesk.Clearing memory k;
        k.totals = [uint256(4), 0, 4, 0, 4e6, 0];
        uint256 actions = writer.count();
        vm.expectRevert(OutcomeDesk.FloatShort.selector);
        desk.settle(id, k, new OutcomeDesk.Shard[](1), new bytes[](1), "");
        assertEq(writer.count(), actions, "no split sent");
        _core(4e8, 0, 0); // the keeper topped the float up: the same call settles
        desk.settle(id, k, new OutcomeDesk.Shard[](1), new bytes[](1), "");
        assertEq(writer.data(writer.count() - 1), _outcomeAction(HyperCore.SPLIT_OUTCOME, 4 * SHARE_WEI));
    }

    function test_the_keeper_moves_the_float_between_hyperevm_and_hypercore() public {
        _wire(IProofVerifier(address(rec)));
        Token(USDC).mint(address(desk), 50e6);
        vm.expectRevert(OutcomeDesk.NotKeeper.selector);
        desk.toCore(20e6);
        vm.expectRevert(OutcomeDesk.NotKeeper.selector);
        desk.toEvm(20e6);
        vm.prank(KEEPER);
        desk.toCore(20e6);
        assertEq(wallet.lastAmount(), 20e6, "bridged to HyperCore");
        assertEq(Token(USDC).balanceOf(address(desk)), 30e6);
        vm.prank(KEEPER);
        desk.toEvm(7e6);
        bytes memory sent = abi.encodePacked(
            uint8(1), uint24(13), abi.encode(HyperCore.systemAddress(0), address(0), type(uint32).max, type(uint32).max, uint64(0), uint64(7e8))
        );
        assertEq(writer.data(writer.count() - 1), sent, "HyperCore USDC to the desk's HyperEVM address, 8 decimals");
    }

    function test_only_usdc_markets_with_their_share_tokens_take_calls() public {
        desk = new OutcomeDesk(address(this), pool, address(0xbeef), OutcomeDesk.Verifiers(rec, rec, rec, rec));
        vm.expectRevert(OutcomeDesk.BadMarket.selector);
        desk.setOutcome(MKT, HIP4_OUTCOME, SHARE_WEI, 14); // quoted in USDC, not this desk's quote
        desk = new OutcomeDesk(address(this), pool, USDC, OutcomeDesk.Verifiers(rec, rec, rec, rec));
        pool.setModule(address(desk), true);
        desk.setScheduler(address(this), true);
        desk.setOutcome(MKT, HIP4_OUTCOME, SHARE_WEI, 14);
        uint64 at = uint64(block.timestamp + 300);
        vm.expectRevert(OutcomeDesk.BadCall.selector);
        desk.schedule(MKT, at); // its HyperCore share tokens are not set: nothing could be checked
        desk.setCoreTokens(MKT, YES_TOKEN, NO_TOKEN);
        desk.schedule(MKT, at);
    }
}

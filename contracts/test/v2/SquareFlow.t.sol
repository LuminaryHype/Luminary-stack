// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPrintRegistry, IProofVerifier} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {CoreDesk} from "../../src/v2/CoreDesk.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {RefReader} from "../../src/v2/RefReader.sol";
import {Reserve} from "../../src/v2/Reserve.sol";
import {SquareDesk} from "../../src/v2/SquareDesk.sol";
import {SquareVault} from "../../src/v2/SquareVault.sol";
import {HonkVerifier as SquareClearHonk} from "../../src/v2/verifiers/SquareClearVerifier.sol";
import {HyperCoreSim} from "./CoreDesk.t.sol";
import {Recorder, Token} from "./PoolV2.t.sol";

/// Square calls end to end on a simulated HyperCore with real SquareClearProofs (circuits_v2/square.fixture.ts): 70 mint
/// and redeem orders rest, one note's value is pinned at $60,000, the call settles through the real verifier, the vault
/// counts the notes and the pool's collateral follows the cash. Orders are placed with a recording verifier.
contract SquareFlowTest is HyperCoreSim {
    string constant DIR = "test/v2/fixtures/";
    uint32 constant SQ = 6;
    address constant USDC = address(0x7e8);

    PoolV2 pool;
    MarketRegistry registry;
    SquareVault vault;
    SquareDesk squares;
    CoreDesk desk;
    Recorder clearRecorder;
    string fx;
    uint256 id;

    function setUp() public {
        try vm.readFile(string.concat(DIR, "square.json")) returns (string memory s) {
            fx = s;
        } catch {}
        vm.warp(1_000_000);
        _install();
        _asset(BTC, BTC_SZ);
        _prices(BTC, 600_000, 600_000); // $60,000
        registry = new MarketRegistry(address(this), address(this));
        MarketRegistry.Market memory m;
        m.kind = MarketRegistry.Kind.Square;
        m.refSource = MarketRegistry.RefSource.HyperCore;
        m.quote = USDC;
        m.coreIndex = BTC;
        m.unit = 1;
        m.bandBps = 100;
        m.maxAge = 60;
        m.callInterval = 300;
        m.maxLeverageX10 = 30;
        m.netCap = 1_000e6;
        m.listed = true;
        registry.setMarket(SQ, m);
        deployCodeTo("PoolV2.t.sol:Token", "", USDC);
        Recorder any = new Recorder();
        pool = new PoolV2(address(this), PoolV2.Verifiers(any, any, any, any, any, any), registry, IPrintRegistry(address(new PrintRegistry())));
        pool.setQuote(USDC, address(0xfeed), 1, 1 hours);
        RefReader ref = new RefReader(registry, 100);
        desk = new CoreDesk(address(this), registry, USDC, 0, 0);
        vault = new SquareVault(address(this), registry, ref, desk, new Reserve(address(this), USDC));
        vault.setSquare(SQ, 60_000e6, 17.5 days, 100_000_000e6, 300);
        clearRecorder = new Recorder();
    }

    function _wire(IProofVerifier clear) internal {
        squares = new SquareDesk(address(this), pool, vault, SquareDesk.Verifiers(new Recorder(), clear, new Recorder()));
        pool.setModule(address(squares), true);
        vault.setSettler(address(squares));
        squares.setScheduler(address(this), true);
        squares.setFee(10);
    }

    function _placeAll(uint256 count) internal returns (uint64 callTime) {
        callTime = uint64(block.timestamp + 300);
        id = squares.schedule(SQ, callTime);
        bytes32[] memory orders = vm.parseJsonBytes32Array(fx, ".commitments");
        for (uint256 i; i < count; i++) {
            SquareDesk.Placement memory p;
            p.root = pool.EMPTY_ROOT();
            p.nullifier = bytes32(i + 1);
            p.change = bytes32(i + 1000);
            p.commitment = orders[i];
            squares.placeOrder(id, p, "", "");
        }
    }

    function _shards() internal view returns (SquareDesk.Shard[] memory s) {
        s = new SquareDesk.Shard[](2);
        for (uint256 k; k < 2; k++) {
            string memory key = string.concat(".shards[", vm.toString(k), "]");
            bytes32[] memory fills = vm.parseJsonBytes32Array(fx, string.concat(key, ".fills"));
            bytes32[] memory refunds = vm.parseJsonBytes32Array(fx, string.concat(key, ".refunds"));
            for (uint256 j; j < 64; j++) {
                s[k].fills[j] = fills[j];
                s[k].refunds[j] = refunds[j];
            }
            s[k].stateOut = vm.parseJsonBytes32(fx, string.concat(key, ".stateOut"));
        }
    }

    function _totals() internal view returns (uint256[4] memory t) {
        string[] memory raw = vm.parseJsonStringArray(fx, ".totals");
        for (uint256 i; i < 4; i++) {
            t[i] = vm.parseUint(raw[i]);
        }
    }

    function _proofs() internal view returns (bytes[] memory p) {
        p = new bytes[](2);
        p[0] = vm.readFileBinary(string.concat(DIR, "square_s0/proof"));
        p[1] = vm.readFileBinary(string.concat(DIR, "square_s1/proof"));
    }

    function test_a_square_call_settles_end_to_end_with_real_proofs() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _wire(IProofVerifier(address(new SquareClearHonk())));
        uint64 callTime = _placeAll(70);
        vm.warp(callTime);
        squares.pin(id);
        assertEq(squares.calls(id).value, 60_000e6, "one note: the index at $60,000");

        uint256[4] memory t = _totals();
        uint256 before = pool.commitmentCount();
        uint256 gas = gasleft();
        squares.settle(id, _shards(), _proofs(), t, "");
        emit log_named_uint("settle gas, 70 Square orders", gas - gasleft());

        assertEq(vault.squares(SQ).units, t[0] - t[1], "the vault counts the notes minted less those redeemed");
        assertEq(squares.collateral(SQ), t[2] - t[3], "the quote in, less what redemptions paid");
        assertGt(pool.commitmentCount(), before);
        assertGt(vault.squares(SQ).mark, 0, "the call's mark is recorded");
    }

    function test_real_shards_refuse_changed_totals_or_outputs() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _wire(IProofVerifier(address(new SquareClearHonk())));
        uint64 callTime = _placeAll(70);
        vm.warp(callTime);
        squares.pin(id);
        uint256[4] memory t = _totals();
        t[0] += 1; // one more note minted
        vm.expectRevert();
        squares.settle(id, _shards(), _proofs(), t, "");
        t = _totals();
        SquareDesk.Shard[] memory s = _shards();
        s[0].fills[1] = bytes32(uint256(s[0].fills[1]) ^ 1);
        vm.expectRevert();
        squares.settle(id, s, _proofs(), t, "");
    }

    function test_redemptions_beyond_collateral_wait_for_the_buffer() public {
        _wire(IProofVerifier(address(clearRecorder)));
        vm.prank(address(squares));
        vault.onMint(SQ, 10e6); // ten notes outstanding from earlier calls
        uint64 callTime = uint64(block.timestamp + 300);
        id = squares.schedule(SQ, callTime);
        SquareDesk.Placement memory p;
        p.root = pool.EMPTY_ROOT();
        p.nullifier = bytes32(uint256(1));
        p.change = bytes32(uint256(2));
        p.commitment = bytes32(uint256(3));
        squares.placeOrder(id, p, "", "");
        vm.warp(callTime);
        squares.pin(id);
        uint256[4] memory t = [uint256(0), 1e6, 0, 59_940e6]; // one note redeemed for $59,940, no collateral yet
        SquareDesk.Shard[] memory s = new SquareDesk.Shard[](1);
        vm.expectRevert(SquareDesk.BufferShort.selector);
        squares.settle(id, s, new bytes[](1), t, "");
        Token(USDC).mint(address(squares), 59_940e6);
        squares.settle(id, s, new bytes[](1), t, "");
        assertEq(Token(USDC).balanceOf(address(pool)), 59_940e6, "the buffer paid the pool");
        assertEq(vault.squares(SQ).units, 9e6);
    }

    function test_only_collateral_above_the_notes_value_goes_to_the_hedge() public {
        _wire(IProofVerifier(address(clearRecorder)));
        uint64 callTime = uint64(block.timestamp + 300);
        id = squares.schedule(SQ, callTime);
        SquareDesk.Placement memory p;
        p.root = pool.EMPTY_ROOT();
        p.nullifier = bytes32(uint256(1));
        p.change = bytes32(uint256(2));
        p.commitment = bytes32(uint256(3));
        squares.placeOrder(id, p, "", "");
        vm.warp(callTime);
        squares.pin(id);
        squares.settle(id, new SquareDesk.Shard[](1), new bytes[](1), [uint256(1e6), 0, 60_060e6, 0], ""); // one note for $60,060
        Token(USDC).mint(address(pool), 60_060e6);
        _prices(BTC, 540_000, 540_000); // -10%: the note is worth $48,600
        vm.expectRevert(SquareDesk.OverSurplus.selector);
        squares.releaseSurplus(SQ, 11_460e6 + 1);
        squares.releaseSurplus(SQ, 11_460e6);
        assertEq(Token(USDC).balanceOf(address(desk)), 11_460e6, "to CoreDesk only");
        assertEq(squares.collateral(SQ), 48_600e6);
    }

    function test_a_halted_market_voids_its_call() public {
        _wire(IProofVerifier(address(clearRecorder)));
        uint64 callTime = uint64(block.timestamp + 300);
        id = squares.schedule(SQ, callTime);
        SquareDesk.Placement memory p;
        p.root = pool.EMPTY_ROOT();
        p.nullifier = bytes32(uint256(1));
        p.change = bytes32(uint256(2));
        p.commitment = bytes32(uint256(3));
        squares.placeOrder(id, p, "", "");
        registry.haltMarket(SQ);
        vm.warp(callTime);
        squares.pin(id);
        assertTrue(squares.calls(id).voided);
        squares.reclaim(id, 0, bytes32(uint256(9)), bytes32(uint256(10)), "");
        assertTrue(pool.spent(bytes32(uint256(9))));
    }
}

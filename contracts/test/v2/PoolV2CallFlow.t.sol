// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IPrintRegistry, IProofVerifier} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {HonkVerifier as AuctionClearV2Honk} from "../../src/v2/verifiers/AuctionClearV2Verifier.sol";
import {MockAggregator} from "../mocks/MockAggregator.sol";
import {Recorder} from "./PoolV2.t.sol";

/// A 70-order spot call (2 shards), and a full 256-order call (4 shards), settled with real AuctionClearProofV2 proofs
/// (circuits_v2/call.fixture.ts): the
/// pool's public inputs are exactly the circuit's, shard by shard, and every output lands once. Orders are placed with a
/// recording order verifier (order_validity_v2 has its own tests); only the settlement proofs are real.
contract PoolV2CallFlowTest is Test {
    string constant DIR = "test/v2/fixtures/";
    address constant ASSET = address(0xc9f9);
    address constant QUOTE = address(0x7e8);
    uint32 constant SPOT = 1;

    PoolV2 pool;
    PrintRegistry prints;
    string fx;
    uint256 id;

    function setUp() public {
        try vm.readFile(string.concat(DIR, "call.json")) returns (string memory s) {
            fx = s;
        } catch {}
        vm.warp(1_000_000);
        MarketRegistry registry = new MarketRegistry(address(this), address(0));
        prints = new PrintRegistry();
        Recorder any = new Recorder();
        pool = new PoolV2(
            address(this),
            PoolV2.Verifiers(any, any, any, any, IProofVerifier(address(new AuctionClearV2Honk())), any),
            registry,
            IPrintRegistry(address(prints))
        );
        prints.setWriter(address(pool));

        MarketRegistry.Market memory m;
        m.kind = MarketRegistry.Kind.Spot;
        m.refSource = MarketRegistry.RefSource.Chainlink;
        m.asset = ASSET;
        m.quote = QUOTE;
        m.feed = address(new MockAggregator("UETH / USD", address(this), 250e8));
        m.unit = 1e12;
        m.bandBps = 500;
        m.maxAge = 1 hours;
        m.callInterval = 300;
        m.listed = true;
        registry.setMarket(SPOT, m);
        pool.setQuote(QUOTE, address(new MockAggregator("USDC / USD", address(this), 1e8)), 1, 1 hours);
        pool.setScheduler(address(this), true);
        pool.setFee(bytes32(uint256(424242)), 5);
    }

    function _proofs() internal view returns (bytes[] memory) {
        return _proofsOf("call", 2);
    }

    function _proofsOf(string memory name, uint256 count) internal view returns (bytes[] memory p) {
        p = new bytes[](count);
        for (uint256 k; k < count; k++) {
            p[k] = vm.readFileBinary(string.concat(DIR, name, "_s", vm.toString(k), "/proof"));
        }
    }

    function _batch() internal view returns (PoolV2.Batch memory) {
        return _batchOf(fx, 2);
    }

    function _batchOf(string memory json, uint256 count) internal pure returns (PoolV2.Batch memory b) {
        b.pStar = vm.parseJsonUint(json, ".pStar");
        b.crossedQty = vm.parseJsonUint(json, ".crossedQty");
        b.feeNote = vm.parseJsonBytes32(json, ".feeNote");
        b.shards = new PoolV2.Shard[](count);
        for (uint256 k; k < count; k++) {
            string memory key = string.concat(".shards[", vm.toString(k), "]");
            bytes32[] memory fills = vm.parseJsonBytes32Array(json, string.concat(key, ".fills"));
            bytes32[] memory residuals = vm.parseJsonBytes32Array(json, string.concat(key, ".residuals"));
            bool[] memory rolls = vm.parseJsonBoolArray(json, string.concat(key, ".rolls"));
            for (uint256 j; j < 64; j++) {
                b.shards[k].fills[j] = fills[j];
                b.shards[k].residuals[j] = residuals[j];
                b.shards[k].rolls[j] = rolls[j];
            }
            b.shards[k].stateOut = vm.parseJsonBytes32(json, string.concat(key, ".stateOut"));
        }
    }

    /// Schedules a call, rests the fixture's orders in it and pins it at $250 / $1.
    function _pinnedCall() internal {
        _pinnedCallOf(fx);
    }

    function _pinnedCallOf(string memory json) internal {
        uint64 callTime = uint64(block.timestamp + 300);
        id = pool.schedule(SPOT, callTime);
        bytes32[] memory orders = vm.parseJsonBytes32Array(json, ".commitments");
        for (uint256 i; i < orders.length; i++) {
            PoolV2.Placement memory p;
            p.root = pool.EMPTY_ROOT();
            p.nullifier = bytes32(i + 1);
            p.change = bytes32(i + 1000);
            p.commitment = orders[i];
            pool.placeOrder(id, p, "", "");
        }
        vm.warp(callTime);
        pool.pin(id);
    }

    function test_a_two_shard_call_settles_with_real_proofs() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _pinnedCall();
        PoolV2.Batch memory b = _batch();
        uint256 before = pool.commitmentCount();
        uint256 gas = gasleft();
        pool.settleBatch(id, b, _proofs(), 0, "");
        emit log_named_uint("settleBatch gas, 2 shards", gas - gasleft());

        assertTrue(pool.calls(id).settled);
        assertEq(pool.commitmentCount(), before + 2 * 70 + 1);
        assertEq(pool.commitments(before), b.shards[0].fills[0]);
        assertEq(pool.commitments(before + 2 * 64 + 1), b.shards[1].residuals[0]);
        assertEq(pool.commitments(before + 2 * 70), b.feeNote);
        assertEq(prints.get(0).pStar, b.pStar);
        assertEq(prints.get(0).crossedQty, b.crossedQty);
    }

    function test_real_shards_refuse_any_change() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _pinnedCall();
        bytes[] memory proofs = _proofs();

        PoolV2.Batch memory b = _batch();
        b.shards[1].fills[3] = bytes32(uint256(b.shards[1].fills[3]) ^ 1); // a fill in the second shard
        vm.expectRevert();
        pool.settleBatch(id, b, proofs, 0, "");

        b = _batch();
        b.pStar += 1; // another price
        vm.expectRevert();
        pool.settleBatch(id, b, proofs, 0, "");

        b = _batch();
        b.shards[0].stateOut = bytes32(uint256(b.shards[0].stateOut) ^ 1); // a broken chain between the shards
        vm.expectRevert();
        pool.settleBatch(id, b, proofs, 0, "");

        b = _batch();
        (proofs[0], proofs[1]) = (proofs[1], proofs[0]); // shards out of order
        vm.expectRevert();
        pool.settleBatch(id, b, proofs, 0, "");

        pool.settleBatch(id, b, _proofs(), 0, ""); // unchanged, it settles
    }

    function test_a_full_256_order_call_settles_in_one_transaction() public {
        string memory full;
        try vm.readFile(string.concat(DIR, "call256.json")) returns (string memory j) {
            full = j;
        } catch {
            vm.skip(true);
        }
        _pinnedCallOf(full);
        PoolV2.Batch memory b = _batchOf(full, 4);
        uint256 gas = gasleft();
        pool.settleBatch(id, b, _proofsOf("call256", 4), 0, "");
        emit log_named_uint("settleBatch gas, 4 shards / 256 orders", gas - gasleft());
        assertTrue(pool.calls(id).settled);
        assertLt(gas - gasleft(), 30_000_000, "fits a 32M-gas transaction with room to spare");
    }
}

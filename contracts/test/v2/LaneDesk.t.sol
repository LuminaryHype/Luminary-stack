// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IPrintRegistry} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {LaneDesk} from "../../src/v2/LaneDesk.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {Gate, Recorder, Token} from "./PoolV2.t.sol";

/// Two pools (standing for Elysium and HyperEVM) and their LaneDesks on one test chain, with recording verifiers: lane-outs,
/// attestations (2 of 3), caps, completion, refunds and replays. Real proofs: LaneFlow.t.sol.
contract LaneDeskTest is Test {
    PoolV2 poolE;
    PoolV2 poolH;
    LaneDesk deskE;
    LaneDesk deskH;
    Recorder transactE;
    Recorder depositH;
    Token usdcE;
    Token usdcH;
    address owner = makeAddr("timelock");
    address exit;
    uint256 exitKey;
    uint256[3] keys = [uint256(0xA11CE), 0xB0B, 0xC0FFEE];
    address[3] attesters;

    function _pool(Recorder deposit, Recorder transact) internal returns (PoolV2 p) {
        Recorder any = new Recorder();
        p = new PoolV2(owner, PoolV2.Verifiers(deposit, any, transact, any, any, any), new MarketRegistry(owner, owner), IPrintRegistry(address(new PrintRegistry())));
    }

    function setUp() public {
        (exit, exitKey) = makeAddrAndKey("exit");
        transactE = new Recorder();
        depositH = new Recorder();
        poolE = _pool(new Recorder(), transactE);
        poolH = _pool(depositH, new Recorder());
        deskE = new LaneDesk(owner, poolE);
        deskH = new LaneDesk(owner, poolH);
        usdcE = new Token();
        usdcH = new Token();
        vm.startPrank(owner);
        poolE.setModule(address(deskE), true);
        poolH.setModule(address(deskH), true);
        poolE.setToken(address(usdcE), true);
        poolH.setToken(address(usdcH), true);
        for (uint256 i; i < 3; i++) {
            attesters[i] = vm.addr(keys[i]);
            deskE.setAttester(attesters[i], true, 1);
            deskH.setAttester(attesters[i], true, 1);
        }
        deskE.setAttester(attesters[0], true, 2);
        deskH.setAttester(attesters[0], true, 2); // 2 of 3
        deskH.setEpochCap(address(usdcH), 100e6);
        vm.stopPrank();
        usdcE.mint(address(poolE), 1_000e6); // the deposits behind poolE's notes
        usdcH.mint(address(deskH), 1_000e6); // inventory pre-positioned on the other side
    }

    function _out(uint256 amount) internal view returns (LaneDesk.Out memory o) {
        o.root = poolE.EMPTY_ROOT();
        o.nullifiers = [bytes32(uint256(1)), bytes32(uint256(2))];
        o.outputs = [bytes32(uint256(3)), bytes32(uint256(4))];
        o.kind = 1;
        o.asset = address(usdcE);
        o.amount = amount;
        o.destChain = block.chainid;
        o.destDesk = address(deskH);
        o.destAsset = address(usdcH);
        o.exit = exit;
    }

    function _lane(uint256 id, uint256 amount) internal view returns (LaneDesk.Lane memory) {
        return LaneDesk.Lane(block.chainid, address(deskE), address(usdcE), id, block.chainid, address(deskH), address(usdcH), 1, amount, exit);
    }

    /// The exit address's signature (EIP-191) for paying lane `lane` into note `commitment` on `desk`'s pool.
    function _exitSig(LaneDesk desk, bytes32 lane, bytes32 commitment) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s_) = vm.sign(exitKey, MessageHashUtils.toEthSignedMessageHash(desk.exitDigest(lane, commitment)));
        return abi.encodePacked(r, s_, v);
    }

    /// Signatures of attesters `a` and `b` (sorted by address, as the desk requires) over `digest`.
    function _sigs(bytes32 digest, uint256 a, uint256 b) internal view returns (bytes[] memory sigs) {
        (uint256 x, uint256 y) = attesters[a] < attesters[b] ? (a, b) : (b, a);
        sigs = new bytes[](2);
        sigs[0] = _sign(keys[x], digest);
        sigs[1] = _sign(keys[y], digest);
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest)));
        return abi.encodePacked(r, s, v);
    }

    function test_a_lane_out_binds_its_destination_and_moves_value_to_inventory() public {
        LaneDesk.Out memory o = _out(40e6);
        deskE.laneOut(o, "");
        assertEq(transactE.count(), 12);
        assertEq(transactE.input(8), bytes32(uint256(40e6)));
        assertEq(transactE.input(9), bytes32(0), "no relayer fee");
        assertEq(transactE.input(10), deskE.laneContext(0, block.chainid, address(deskH), address(usdcH), 1, exit), "bound to this lane's destination");
        assertTrue(transactE.input(10) != poolE.context(address(deskE), address(0), 0), "not a context the pool itself accepts");
        assertTrue(poolE.spent(bytes32(uint256(1))) && poolE.spent(bytes32(uint256(2))));
        assertEq(usdcE.balanceOf(address(deskE)), 40e6);
        assertEq(deskE.outs(0), deskE.laneHash(_lane(0, 40e6)));

        o.nullifiers = [bytes32(uint256(5)), bytes32(uint256(6))];
        deskE.laneOut(o, ""); // the next lane has its own id, so its own context
        assertTrue(transactE.input(10) != deskE.laneContext(0, block.chainid, address(deskH), address(usdcH), 1, exit));
    }

    function test_attest_then_complete_into_a_note_for_the_exit_address() public {
        deskE.laneOut(_out(40e6), "");
        LaneDesk.Lane memory l = _lane(0, 40e6);
        bytes32 h = deskH.laneHash(l);
        deskH.attest(l, _sigs(h, 0, 2));
        assertEq(deskH.status(h), 1);

        vm.expectEmit(address(poolH));
        emit PoolV2.Deposited(exit, 1, address(usdcH), 40e6, bytes32(uint256(77)), poolH.labelOf(exit, 0));
        deskH.complete(l, bytes32(uint256(77)), "", _exitSig(deskH, h, bytes32(uint256(77))));
        assertEq(usdcH.balanceOf(address(poolH)), 40e6, "paid from the desk's inventory");
        assertEq(depositH.input(4), bytes32(poolH.labelOf(exit, 0)), "labelled for the exit address");
        bytes memory sig78 = _exitSig(deskH, h, bytes32(uint256(78)));
        vm.expectRevert(LaneDesk.NotAttested.selector);
        deskH.complete(l, bytes32(uint256(78)), "", sig78);
    }

    /// A deposit proof can name any owner: only the exit address's signature decides whose note an attested lane becomes.
    function test_only_the_exit_address_chooses_the_note() public {
        deskE.laneOut(_out(40e6), "");
        LaneDesk.Lane memory l = _lane(0, 40e6);
        bytes32 h = deskH.laneHash(l);
        deskH.attest(l, _sigs(h, 0, 2));
        bytes memory forMine = _exitSig(deskH, h, bytes32(uint256(77)));
        vm.expectRevert(LaneDesk.BadSignatures.selector); // a front-runner's own note, with the exit's signature for another
        deskH.complete(l, bytes32(uint256(66)), "", forMine);
        (, uint256 thief) = makeAddrAndKey("thief");
        bytes32 d = MessageHashUtils.toEthSignedMessageHash(deskH.exitDigest(h, bytes32(uint256(66))));
        (uint8 v, bytes32 r, bytes32 s_) = vm.sign(thief, d);
        vm.expectRevert(LaneDesk.BadSignatures.selector); // signed by anyone but the exit address
        deskH.complete(l, bytes32(uint256(66)), "", abi.encodePacked(r, s_, v));
        bytes32 other = MessageHashUtils.toEthSignedMessageHash(deskE.exitDigest(h, bytes32(uint256(77))));
        (v, r, s_) = vm.sign(exitKey, other);
        vm.expectRevert(LaneDesk.BadSignatures.selector); // the exit's signature for another desk
        deskH.complete(l, bytes32(uint256(77)), "", abi.encodePacked(r, s_, v));
        deskH.complete(l, bytes32(uint256(77)), "", forMine);
        assertEq(deskH.status(h), 2);
    }

    function test_attestations_need_two_distinct_attesters_in_order() public {
        LaneDesk.Lane memory l = _lane(0, 40e6);
        bytes32 h = deskH.laneHash(l);
        bytes[] memory one = new bytes[](1);
        one[0] = _sign(keys[0], h);
        vm.expectRevert(LaneDesk.BadSignatures.selector);
        deskH.attest(l, one);

        bytes[] memory twice = new bytes[](2);
        twice[0] = _sign(keys[0], h);
        twice[1] = _sign(keys[0], h);
        vm.expectRevert(LaneDesk.BadSignatures.selector);
        deskH.attest(l, twice);

        bytes[] memory sorted = _sigs(h, 0, 1);
        bytes[] memory reversed = new bytes[](2);
        (reversed[0], reversed[1]) = (sorted[1], sorted[0]);
        vm.expectRevert(LaneDesk.BadSignatures.selector);
        deskH.attest(l, reversed);

        bytes[] memory stranger = new bytes[](2);
        (uint256 x, uint256 y) = attesters[0] < vm.addr(0xBAD) ? (keys[0], uint256(0xBAD)) : (uint256(0xBAD), keys[0]);
        stranger[0] = _sign(x, h);
        stranger[1] = _sign(y, h);
        vm.expectRevert(LaneDesk.BadSignatures.selector);
        deskH.attest(l, stranger);

        bytes[] memory other = _sigs(deskH.laneHash(_lane(0, 41e6)), 0, 1); // signed for another amount
        vm.expectRevert(LaneDesk.BadSignatures.selector);
        deskH.attest(l, other);

        deskH.attest(l, sorted);
        vm.expectRevert(LaneDesk.AlreadyDone.selector);
        deskH.attest(l, sorted);
    }

    function test_the_epoch_cap_bounds_what_attesters_can_mint() public {
        LaneDesk.Lane memory a = _lane(0, 70e6);
        LaneDesk.Lane memory b = _lane(1, 31e6);
        bytes[] memory sa = _sigs(deskH.laneHash(a), 0, 1);
        bytes[] memory sb = _sigs(deskH.laneHash(b), 0, 1);
        deskH.attest(a, sa);
        vm.expectRevert(LaneDesk.OverCap.selector);
        deskH.attest(b, sb);
        vm.warp(block.timestamp + 1 days); // a new epoch
        deskH.attest(b, sb);
    }

    function test_a_lane_for_another_desk_or_chain_is_refused() public {
        LaneDesk.Lane memory l = _lane(0, 40e6);
        l.destDesk = address(deskE);
        bytes[] memory s1 = _sigs(deskH.laneHash(l), 0, 1);
        vm.expectRevert(LaneDesk.BadLane.selector);
        deskH.attest(l, s1);
        l.destDesk = address(deskH);
        l.destChain = 999;
        bytes[] memory s2 = _sigs(deskH.laneHash(l), 0, 1);
        vm.expectRevert(LaneDesk.BadLane.selector);
        deskH.attest(l, s2);
    }

    function test_a_cancelled_lane_comes_back_to_the_exit_address() public {
        deskE.laneOut(_out(40e6), "");
        LaneDesk.Lane memory l = _lane(0, 40e6);
        bytes32 cancel = keccak256(abi.encode(keccak256("luminary.lane.cancel"), deskE.laneHash(l)));
        bytes[] memory notCancel = _sigs(deskE.laneHash(l), 0, 1);
        bytes[] memory sc = _sigs(cancel, 0, 1);
        bytes memory sig88 = _exitSig(deskE, deskE.laneHash(l), bytes32(uint256(88)));
        bytes memory sig89 = _exitSig(deskE, deskE.laneHash(l), bytes32(uint256(89)));
        vm.expectRevert(LaneDesk.BadSignatures.selector); // the lane's own signature is not a cancel
        deskE.refund(l, bytes32(uint256(88)), "", notCancel, sig88);
        vm.expectRevert(LaneDesk.BadSignatures.selector); // the exit address chooses the refund note too
        deskE.refund(l, bytes32(uint256(87)), "", sc, sig88);
        uint256 before = usdcE.balanceOf(address(poolE));
        deskE.refund(l, bytes32(uint256(88)), "", sc, sig88);
        assertEq(usdcE.balanceOf(address(poolE)), before + 40e6, "back into the pool as the exit address's note");
        vm.expectRevert(LaneDesk.BadLane.selector);
        deskE.refund(l, bytes32(uint256(89)), "", sc, sig89);
    }

    function test_screening_applies_to_the_exit_address() public {
        Gate gate = new Gate();
        vm.prank(owner);
        poolH.setGate(gate);
        gate.set(exit, true, false, bytes32(0));
        LaneDesk.Lane memory l = _lane(0, 40e6);
        deskH.attest(l, _sigs(deskH.laneHash(l), 0, 1));
        bytes memory sig = _exitSig(deskH, deskH.laneHash(l), bytes32(uint256(77)));
        vm.expectRevert(PoolV2.Blocked.selector);
        deskH.complete(l, bytes32(uint256(77)), "", sig);
    }

    function test_only_tokens_and_only_the_owner_moves_inventory() public {
        LaneDesk.Out memory o = _out(40e6);
        o.asset = address(0);
        vm.expectRevert(LaneDesk.BadLane.selector);
        deskE.laneOut(o, "");
        vm.expectRevert(LaneDesk.NotOwner.selector);
        deskH.rebalance(address(usdcH), address(this), 1);
        vm.prank(owner);
        deskH.rebalance(address(usdcH), owner, 1);
        vm.prank(owner);
        vm.expectRevert(LaneDesk.BadSignatures.selector); // a threshold above the set
        deskH.setAttester(attesters[0], true, 4);
    }
}

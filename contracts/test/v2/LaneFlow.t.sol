// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IProofVerifier} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {LaneDesk} from "../../src/v2/LaneDesk.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {HonkVerifier as DepositV2Honk} from "../../src/v2/verifiers/DepositV2Verifier.sol";
import {HonkVerifier as TransactV2Honk} from "../../src/v2/verifiers/TransactV2Verifier.sol";
import {HonkVerifier as TreeUpdateHonk} from "../../src/verifiers/TreeUpdateVerifier.sol";
import {Recorder, Token} from "./PoolV2.t.sol";

/// A lane end to end with real proofs (circuits_v2/lane.fixture.ts): 100 USDC shielded on pool E, 40 of it sent out on
/// the lane (a TransactProofV2 bound to the lane's destination), attested, and landing on pool H as the exit address's
/// note (a DepositProofV2 for its label), paid from LaneDesk H's inventory.
contract LaneFlowTest is Test {
    string constant DIR = "test/v2/fixtures/";
    address constant POOL_E = address(0xe0001);
    address constant POOL_H = address(0xe0002);
    address constant DESK_E = address(0xd0001);
    address constant DESK_H = address(0xd0002);
    address constant USDC_E = address(0xc0001);
    address constant USDC_H = address(0xc0002);
    address constant DEPOSITOR = address(0xd0d0);
    uint256 constant EXIT_KEY = 0xe71; // the exit address signs its arrival note (LaneDesk.exitDigest)
    address constant EXIT = 0x602D0849864c5bA5B4C2F4267976c9A705c27e72; // vm.addr(EXIT_KEY)
    uint256 constant ATTESTER_KEY = 0xA77E57;
    uint8 constant MARGIN = 1;

    PoolV2 poolE;
    PoolV2 poolH;
    LaneDesk deskE;
    LaneDesk deskH;
    string fx;

    function setUp() public {
        try vm.readFile(string.concat(DIR, "lane.json")) returns (string memory s) {
            fx = s;
        } catch {}
        MarketRegistry registry = new MarketRegistry(address(this), address(0));
        Recorder any = new Recorder();
        PoolV2.Verifiers memory v = PoolV2.Verifiers(
            IProofVerifier(address(new DepositV2Honk())), IProofVerifier(address(new TreeUpdateHonk())), IProofVerifier(address(new TransactV2Honk())), any, any, any
        );
        deployCodeTo("PoolV2.sol:PoolV2", abi.encode(address(this), v, address(registry), address(new PrintRegistry())), POOL_E);
        deployCodeTo("PoolV2.sol:PoolV2", abi.encode(address(this), v, address(registry), address(new PrintRegistry())), POOL_H);
        poolE = PoolV2(payable(POOL_E));
        poolH = PoolV2(payable(POOL_H));
        deployCodeTo("LaneDesk.sol:LaneDesk", abi.encode(address(this), POOL_E), DESK_E);
        deployCodeTo("LaneDesk.sol:LaneDesk", abi.encode(address(this), POOL_H), DESK_H);
        deskE = LaneDesk(DESK_E);
        deskH = LaneDesk(DESK_H);
        deployCodeTo("PoolV2.t.sol:Token", "", USDC_E);
        deployCodeTo("PoolV2.t.sol:Token", "", USDC_H);
        poolE.setToken(USDC_E, true);
        poolH.setToken(USDC_H, true);
        poolE.setModule(DESK_E, true);
        poolH.setModule(DESK_H, true);
        deskH.setAttester(vm.addr(ATTESTER_KEY), true, 1);
        deskH.setEpochCap(USDC_H, 1_000e6);
        Token(USDC_E).mint(DEPOSITOR, 100e6);
        Token(USDC_H).mint(DESK_H, 500e6); // inventory pre-positioned on H
        vm.prank(DEPOSITOR);
        Token(USDC_E).approve(POOL_E, type(uint256).max);
    }

    function _proof(string memory name) internal view returns (bytes memory) {
        return vm.readFileBinary(string.concat(DIR, name, "/proof"));
    }

    function _b32(string memory key) internal view returns (bytes32) {
        return vm.parseJsonBytes32(fx, key);
    }

    function _out() internal view returns (LaneDesk.Out memory o) {
        o.root = _b32(".root");
        o.nullifiers = [_b32(".out.nullifiers[0]"), _b32(".out.nullifiers[1]")];
        o.outputs = [_b32(".out.outputs[0]"), _b32(".out.outputs[1]")];
        o.kind = MARGIN;
        o.asset = USDC_E;
        o.amount = 40e6;
        o.destChain = block.chainid;
        o.destDesk = DESK_H;
        o.destAsset = USDC_H;
        o.exit = EXIT;
    }

    function _shielded() internal {
        vm.prank(DEPOSITOR);
        poolE.deposit(MARGIN, USDC_E, 100e6, _b32(".deposit"), _proof("lane_deposit"));
        poolE.advanceTree(1, _b32(".root"), _proof("lane_advance"));
    }

    function test_value_crosses_the_lane_with_real_proofs() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _shielded();
        deskE.laneOut(_out(), _proof("lane_out"));
        assertEq(Token(USDC_E).balanceOf(DESK_E), 40e6, "the released value joined E's inventory");
        assertEq(Token(USDC_E).balanceOf(POOL_E), 60e6, "the change stays shielded");

        LaneDesk.Lane memory l = LaneDesk.Lane(block.chainid, DESK_E, USDC_E, 0, block.chainid, DESK_H, USDC_H, MARGIN, 40e6, EXIT);
        // the attester service's hash of this lane (src/shielded/v2/lane.check.ts)
        assertEq(deskH.laneHash(l), 0xd61d2ed2a7100c730dd27c600fee54044cb20a6a04c77c94098b5ee5e03df126);
        bytes[] memory sigs = new bytes[](1);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ATTESTER_KEY, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", deskH.laneHash(l))));
        sigs[0] = abi.encodePacked(r, s, v);
        deskH.attest(l, sigs);
        assertEq(vm.addr(EXIT_KEY), EXIT);
        (uint8 ev, bytes32 er, bytes32 es) = vm.sign(EXIT_KEY, MessageHashUtils.toEthSignedMessageHash(deskH.exitDigest(deskH.laneHash(l), _b32(".landed"))));
        deskH.complete(l, _b32(".landed"), _proof("lane_in"), abi.encodePacked(er, es, ev));
        assertEq(Token(USDC_H).balanceOf(POOL_H), 40e6, "landed on H as the exit address's note");
        assertEq(Token(USDC_H).balanceOf(DESK_H), 460e6);
        assertEq(poolH.depositNonce(EXIT), 1, "labelled for the exit address");
    }

    function test_a_lane_out_proof_cannot_be_redirected() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _shielded();
        bytes memory proof = _proof("lane_out");
        LaneDesk.Out memory o = _out();
        o.exit = address(0xBAD); // someone else's exit
        vm.expectRevert();
        deskE.laneOut(o, proof);
        o = _out();
        o.destAsset = USDC_E; // another asset over there
        vm.expectRevert();
        deskE.laneOut(o, proof);
        o = _out();
        o.amount = 41e6;
        vm.expectRevert();
        deskE.laneOut(o, proof);

        // nor used in the pool itself: its context is not the pool's
        PoolV2.Transaction memory t;
        t.root = o.root;
        t.nullifiers = o.nullifiers;
        t.outputs = o.outputs;
        t.kind = MARGIN;
        t.asset = USDC_E;
        t.released = 40e6;
        t.to = DESK_E;
        vm.expectRevert();
        poolE.transact(t, proof, "");

        deskE.laneOut(_out(), proof); // as proven, it goes out once
        assertTrue(poolE.spent(o.nullifiers[0]));
        vm.expectRevert(); // a second time it would be lane 1, a context the proof does not carry (and its notes are spent)
        deskE.laneOut(_out(), proof);
    }
}

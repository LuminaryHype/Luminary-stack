// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IProofVerifier} from "../../src/Interfaces.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {Token} from "./PoolV2.t.sol";
// Every bb-generated verifier is named HonkVerifier; aliases keep them apart.
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {HonkVerifier as AuctionClearV2Honk} from "../../src/v2/verifiers/AuctionClearV2Verifier.sol";
import {HonkVerifier as DepositV2Honk} from "../../src/v2/verifiers/DepositV2Verifier.sol";
import {HonkVerifier as OrderValidityV2Honk} from "../../src/v2/verifiers/OrderValidityV2Verifier.sol";
import {HonkVerifier as ReclaimV2Honk} from "../../src/v2/verifiers/ReclaimV2Verifier.sol";
import {HonkVerifier as TransactV2Honk} from "../../src/v2/verifiers/TransactV2Verifier.sol";
import {HonkVerifier as TreeUpdateHonk} from "../../src/verifiers/TreeUpdateVerifier.sol";

/// PoolV2 against the real verifiers, with the proofs from `bun circuits_v2/flow.fixture.ts` (skipped when absent):
/// a 100 USDC margin deposit, appended; 40 withdrawn to a recipient with 60 of change; the outputs appended; the change
/// ragequit to the depositor with the deposit's label public. Then the same proofs fail when anything is changed.
contract PoolV2FlowTest is Test {
    string constant DIR = "test/v2/fixtures/";
    address constant POOL = 0x00000000000000000000000000000000000A0c72;
    address constant USDC = 0x00000000000000000000000000000000000007e8;
    address constant DEPOSITOR = 0x000000000000000000000000000000000000d0D0;
    address constant TO = 0x000000000000000000000000000000000000a11c;
    uint8 constant MARGIN = 1;

    PoolV2 pool;
    string fx;

    function setUp() public {
        if (!vm.exists(string.concat(DIR, "flow.json"))) return;
        fx = vm.readFile(string.concat(DIR, "flow.json"));
        MarketRegistry registry = new MarketRegistry(address(this), address(0));
        PoolV2.Verifiers memory v = PoolV2.Verifiers(
            IProofVerifier(address(new DepositV2Honk())),
            IProofVerifier(address(new TreeUpdateHonk())),
            IProofVerifier(address(new TransactV2Honk())),
            IProofVerifier(address(new OrderValidityV2Honk())),
            IProofVerifier(address(new AuctionClearV2Honk())),
            IProofVerifier(address(new ReclaimV2Honk()))
        );
        deployCodeTo("PoolV2.sol:PoolV2", abi.encode(address(this), v, address(registry), address(new PrintRegistry())), POOL);
        pool = PoolV2(payable(POOL));
        deployCodeTo("PoolV2.t.sol:Token", "", USDC);
        pool.setToken(USDC, true);
        Token(USDC).mint(DEPOSITOR, 100e6);
        vm.prank(DEPOSITOR);
        Token(USDC).approve(POOL, type(uint256).max);
    }

    function _proof(string memory name) internal view returns (bytes memory) {
        return vm.readFileBinary(string.concat(DIR, name, "/proof"));
    }

    function _b32(string memory key) internal view returns (bytes32) {
        return vm.parseJsonBytes32(fx, key);
    }

    function _tx(string memory key, bytes32 root, uint256 released, address to) internal view returns (PoolV2.Transaction memory t) {
        t.root = root;
        t.nullifiers = [_b32(string.concat(key, ".nullifiers[0]")), _b32(string.concat(key, ".nullifiers[1]"))];
        t.outputs = [_b32(string.concat(key, ".outputs[0]")), _b32(string.concat(key, ".outputs[1]"))];
        t.kind = MARGIN;
        t.asset = USDC;
        t.released = released;
        t.to = to;
    }

    function _depositAndAppend() internal {
        vm.prank(DEPOSITOR);
        pool.deposit(MARGIN, USDC, 100e6, _b32(".deposit"), _proof("v2_deposit"));
        bytes32 root1 = _b32(".root1");
        pool.advanceTree(1, root1, _proof("v2_advance1"));
        assertEq(pool.root(), root1);
    }

    function test_the_whole_v2_flow_with_real_proofs() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _depositAndAppend();
        assertEq(Token(USDC).balanceOf(POOL), 100e6);

        pool.transact(_tx(".withdraw", _b32(".root1"), 40e6, TO), _proof("v2_withdraw"), "");
        assertEq(Token(USDC).balanceOf(TO), 40e6);

        bytes32 root2 = _b32(".root2");
        pool.advanceTree(2, root2, _proof("v2_advance2"));
        pool.ragequit(_tx(".ragequit", root2, 60e6, DEPOSITOR), 0, _proof("v2_ragequit"), "");
        assertEq(Token(USDC).balanceOf(DEPOSITOR), 60e6);
        assertEq(Token(USDC).balanceOf(POOL), 0, "every unit accounted for");
    }

    function test_the_deposit_proof_binds_its_kind_and_amount() public {
        if (bytes(fx).length == 0) vm.skip(true);
        bytes memory proof = _proof("v2_deposit");
        vm.startPrank(DEPOSITOR);
        vm.expectRevert(); // the proof is for a margin note: as an asset note it does not verify
        pool.deposit(0, USDC, 100e6, _b32(".deposit"), proof);
        vm.expectRevert(); // nor for another amount
        pool.deposit(MARGIN, USDC, 99e6, _b32(".deposit"), proof);
        vm.stopPrank();
    }

    function test_the_withdrawal_proof_binds_recipient_amount_and_kind() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _depositAndAppend();
        bytes memory proof = _proof("v2_withdraw");
        PoolV2.Transaction memory t = _tx(".withdraw", _b32(".root1"), 40e6, TO);

        t.to = DEPOSITOR; // redirected
        vm.expectRevert();
        pool.transact(t, proof, "");
        t.to = TO;
        t.released = 41e6; // more value
        vm.expectRevert();
        pool.transact(t, proof, "");
        t.released = 40e6;
        t.kind = 0; // the same notes as asset notes
        vm.expectRevert();
        pool.transact(t, proof, "");
        t.kind = MARGIN;
        pool.transact(t, proof, ""); // unchanged, it goes through once
        vm.expectRevert(PoolV2.NoteSpent.selector);
        pool.transact(t, proof, "");
    }

    function test_the_ragequit_proof_pays_only_the_depositor() public {
        if (bytes(fx).length == 0) vm.skip(true);
        _depositAndAppend();
        pool.transact(_tx(".withdraw", _b32(".root1"), 40e6, TO), _proof("v2_withdraw"), "");
        bytes32 root2 = _b32(".root2");
        pool.advanceTree(2, root2, _proof("v2_advance2"));
        PoolV2.Transaction memory r = _tx(".ragequit", root2, 60e6, DEPOSITOR);
        r.to = TO; // TO made no deposit
        vm.expectRevert(PoolV2.BadAmount.selector);
        pool.ragequit(r, 0, _proof("v2_ragequit"), "");
    }
}

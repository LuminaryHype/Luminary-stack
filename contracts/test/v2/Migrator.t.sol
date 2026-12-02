// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {AuctionPool} from "../../src/AuctionPool.sol";
import {IPrintRegistry} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {Migrator} from "../../src/v2/Migrator.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {Recorder, Token} from "./PoolV2.t.sol";

/// Pays a V1 withdrawal the way AuctionPool.transact does (its proofs are covered by V1's own tests): anyone may call it,
/// each first nullifier once.
contract MockV1 {
    mapping(bytes32 => bool) public spent;

    receive() external payable {}

    function transact(AuctionPool.Transaction calldata t, bytes calldata, bytes calldata) external {
        require(!spent[t.nullifiers[0]], "spent");
        spent[t.nullifiers[0]] = true;
        if (t.asset == address(0)) {
            (bool ok,) = t.to.call{value: t.released}("");
            require(ok);
        } else {
            Token(t.asset).transfer(t.to, t.released);
        }
    }
}

contract MigratorTest is Test {
    MockV1 v1;
    PoolV2 v2;
    Migrator mig;
    Recorder depositV;
    Token usdc;
    address owner = makeAddr("timelock");
    address exitTo = makeAddr("fresh exit address");
    address anyone = makeAddr("anyone");

    function setUp() public {
        v1 = new MockV1();
        depositV = new Recorder();
        v2 = new PoolV2(
            owner,
            PoolV2.Verifiers(depositV, new Recorder(), new Recorder(), new Recorder(), new Recorder(), new Recorder()),
            new MarketRegistry(owner, owner),
            IPrintRegistry(address(new PrintRegistry()))
        );
        mig = new Migrator(AuctionPool(payable(address(v1))), v2);
        usdc = new Token();
        usdc.mint(address(v1), 1_000e6);
        vm.deal(address(v1), 10 ether);
        vm.startPrank(owner);
        v2.setToken(address(usdc), true);
        v2.setToken(address(0), true);
        v2.setMigrator(address(mig));
        v2.setGuardian(owner);
        vm.stopPrank();
    }

    function _intent(address asset, uint256 amount) internal view returns (Migrator.Intent memory i) {
        i = Migrator.Intent({asset: asset, amount: amount, kind: 1, commitment: bytes32(uint256(77)), exitTo: exitTo});
    }

    function _v1tx(Migrator.Intent memory i, bytes32 nullifier) internal view returns (AuctionPool.Transaction memory t) {
        t.nullifiers = [nullifier, bytes32(uint256(2))];
        t.asset = i.asset;
        t.released = i.amount;
        t.to = mig.escrowOf(i);
    }

    function test_migrates_a_v1_withdrawal_into_a_v2_note_for_the_exit_address() public {
        Migrator.Intent memory i = _intent(address(usdc), 100e6);
        uint256 label = v2.labelOf(exitTo, 0);
        mig.migrate(_v1tx(i, bytes32(uint256(1))), "", "", i, "");
        assertEq(usdc.balanceOf(address(v2)), 100e6, "in the V2 pool");
        assertEq(usdc.balanceOf(address(mig)), 0, "nothing left behind");
        assertEq(v2.commitmentCount(), 1);
        assertEq(depositV.input(0), bytes32(uint256(77)), "the intent's commitment");
        assertEq(depositV.input(1), bytes32(uint256(1)), "margin");
        assertEq(depositV.input(4), bytes32(label), "labelled for the exit address, so its ragequit pays it");
        assertEq(v2.depositNonce(exitTo), 1);
    }

    function test_the_v1_withdrawal_must_pay_this_intents_escrow() public {
        Migrator.Intent memory i = _intent(address(usdc), 100e6);
        AuctionPool.Transaction memory t = _v1tx(i, bytes32(uint256(1)));
        t.to = anyone;
        vm.expectRevert(Migrator.WrongEscrow.selector);
        mig.migrate(t, "", "", i, "");
        t = _v1tx(i, bytes32(uint256(1)));
        t.released = 99e6;
        vm.expectRevert(Migrator.WrongEscrow.selector);
        mig.migrate(t, "", "", i, "");
    }

    function test_a_copied_v1_proof_only_ever_completes_the_users_own_intent() public {
        Migrator.Intent memory i = _intent(address(usdc), 100e6);
        // someone submits the user's V1 proof alone: the value waits at the escrow, nowhere else
        vm.prank(anyone);
        v1.transact(_v1tx(i, bytes32(uint256(1))), "", "");
        assertEq(usdc.balanceOf(mig.escrowOf(i)), 100e6);

        // anyone can finish it, but only into the intent's exact V2 note, and only once
        vm.prank(anyone);
        mig.complete(i, "");
        assertEq(usdc.balanceOf(address(v2)), 100e6);
        assertEq(v2.depositNonce(exitTo), 1);
        vm.expectRevert();
        mig.complete(i, "");
        vm.prank(exitTo);
        vm.expectRevert();
        mig.bail(i);
    }

    function test_another_intent_cannot_take_an_escrow() public {
        Migrator.Intent memory i = _intent(address(usdc), 100e6);
        v1.transact(_v1tx(i, bytes32(uint256(1))), "", "");
        Migrator.Intent memory other = i;
        other.exitTo = anyone; // same value, another exit address: another escrow, which holds nothing
        vm.expectRevert(Migrator.ShortEscrow.selector);
        mig.complete(other, "");
        other = i;
        other.commitment = bytes32(uint256(78));
        vm.expectRevert(Migrator.ShortEscrow.selector);
        mig.complete(other, "");
    }

    function test_completing_before_the_v1_withdrawal_fails() public {
        Migrator.Intent memory i = _intent(address(usdc), 100e6);
        vm.expectRevert(Migrator.ShortEscrow.selector);
        mig.complete(i, "");
    }

    function test_bail_pays_the_exit_address_when_v2_will_not_take_it() public {
        Migrator.Intent memory i = _intent(address(usdc), 100e6);
        v1.transact(_v1tx(i, bytes32(uint256(1))), "", "");
        vm.prank(owner);
        v2.pauseEntries();
        vm.expectRevert(PoolV2.IsPaused.selector);
        mig.complete(i, "");

        vm.prank(anyone);
        vm.expectRevert(Migrator.NotExitAddress.selector);
        mig.bail(i);
        vm.prank(exitTo);
        mig.bail(i);
        assertEq(usdc.balanceOf(exitTo), 100e6);
        vm.prank(owner);
        v2.resumeEntries();
        vm.expectRevert(); // bailed: the escrow is spent
        mig.complete(i, "");
    }

    function test_migrates_the_native_coin() public {
        Migrator.Intent memory i = _intent(address(0), 1 ether);
        mig.migrate(_v1tx(i, bytes32(uint256(1))), "", "", i, "");
        assertEq(address(v2).balance, 1 ether);
        assertEq(address(mig).balance, 0);

        Migrator.Intent memory j = _intent(address(0), 2 ether);
        j.commitment = bytes32(uint256(79));
        v1.transact(_v1tx(j, bytes32(uint256(5))), "", "");
        vm.prank(exitTo);
        mig.bail(j);
        assertEq(exitTo.balance, 2 ether);
    }

    function test_only_the_migrator_deposits_for_others_and_it_is_set_once() public {
        vm.prank(anyone);
        vm.expectRevert(PoolV2.NotMigrator.selector);
        v2.depositFor(anyone, 0, address(usdc), 1, bytes32(uint256(1)), "");
        vm.prank(owner);
        vm.expectRevert(PoolV2.AlreadySet.selector);
        v2.setMigrator(anyone);
    }

    function test_dust_sent_to_an_escrow_does_not_block_it() public {
        Migrator.Intent memory i = _intent(address(usdc), 100e6);
        usdc.mint(address(this), 5);
        usdc.transfer(mig.escrowOf(i), 5); // griefing dust before the withdrawal lands
        mig.migrate(_v1tx(i, bytes32(uint256(1))), "", "", i, "");
        assertEq(usdc.balanceOf(address(v2)), 100e6);
    }
}

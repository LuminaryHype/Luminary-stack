// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {CreatorFeeSplitter} from "../../src/v2/CreatorFeeSplitter.sol";

contract Refuser {
    receive() external payable {
        revert();
    }
}

contract Reenterer {
    CreatorFeeSplitter public s;

    function set(CreatorFeeSplitter s_) external {
        s = s_;
    }

    receive() external payable {
        s.split();
    }
}

contract CreatorFeeSplitterTest is Test {
    address ops = makeAddr("ops");
    address reserve = makeAddr("reserve");
    CreatorFeeSplitter s;

    function setUp() public {
        s = new CreatorFeeSplitter(ops, reserve);
    }

    function test_splits70_30() public {
        vm.deal(address(this), 10 ether);
        (bool ok,) = address(s).call{value: 10 ether}("");
        assertTrue(ok);
        s.split();
        assertEq(ops.balance, 7 ether);
        assertEq(reserve.balance, 3 ether);
        assertEq(address(s).balance, 0);
    }

    function testFuzz_splitConservesValue(uint96 amount) public {
        vm.deal(address(s), amount);
        vm.prank(makeAddr("anyone"));
        s.split();
        assertEq(ops.balance + reserve.balance, amount);
        assertEq(ops.balance, (uint256(amount) * 7000) / 10_000);
    }

    function test_emptySplitIsNoop() public {
        s.split();
        assertEq(ops.balance + reserve.balance, 0);
    }

    function test_refusingRecipientReverts() public {
        CreatorFeeSplitter bad = new CreatorFeeSplitter(address(new Refuser()), reserve);
        vm.deal(address(bad), 1 ether);
        vm.expectRevert(CreatorFeeSplitter.TransferFailed.selector);
        bad.split();
        assertEq(address(bad).balance, 1 ether);
    }

    function test_reentryReverts() public {
        Reenterer r = new Reenterer();
        CreatorFeeSplitter t = new CreatorFeeSplitter(address(r), reserve);
        r.set(t);
        vm.deal(address(t), 1 ether);
        vm.expectRevert(CreatorFeeSplitter.TransferFailed.selector);
        t.split();
    }

    function test_zeroAddressRejected() public {
        vm.expectRevert(CreatorFeeSplitter.ZeroAddress.selector);
        new CreatorFeeSplitter(address(0), reserve);
    }
}

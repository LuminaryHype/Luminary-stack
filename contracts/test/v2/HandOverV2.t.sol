// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {HandOverV2, IOwned} from "../../script/HandOverV2.s.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {OutcomeAdmin} from "../../src/v2/OutcomeAdmin.sol";
import {OutcomeDesk} from "../../src/v2/OutcomeDesk.sol";

interface ISafe {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

/// The hand-off run against forks of the live chains (skipped unless HYPEREVM_RPC_URL / ELYSIUM_RPC_URL are set):
/// every V2 contract ends owned by the timelock (or, on HyperEVM, the OutcomeAdmin), the deployer keeps no power, the
/// Safe is the timelock's only role holder, and the lister can list one weekly outcome exactly like 402 and nothing else.
contract HandOverV2Test is Test {
    address constant V1_SAFE = 0x6Cc54Bb49D9f26b2968A09F2019021D77381EA97;
    string constant V1_SIGNERS =
        "0x5539EFc8a298dEe3cAf8eE9a2Ba914CFd90C14Cb,0x96684a08132E75957Be02f3688895AcFe8aB74eF,0xc5d857Ae8968e85a5f6Ee134a3144990BA805eBf";

    function _fork(string memory name) internal {
        string memory rpc = vm.envOr(name, string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.createSelectFork(rpc);
    }

    function _handOver() internal returns (HandOverV2.Done memory d, address me) {
        vm.setEnv("SAFE_SIGNERS", V1_SIGNERS);
        HandOverV2 s = new HandOverV2();
        string[] memory n = s.names();
        string memory j = vm.readFile(string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), "-v2.json"));
        me = IOwned(vm.parseJsonAddress(j, ".MarketRegistry")).owner();
        d = s.run();
        assertEq(d.moved.length, n.length);

        TimelockController t = d.timelock;
        assertEq(t.getMinDelay(), 48 hours);
        bytes32[4] memory roles = [t.PROPOSER_ROLE(), t.CANCELLER_ROLE(), t.EXECUTOR_ROLE(), t.DEFAULT_ADMIN_ROLE()];
        for (uint256 r; r < 4; r++) {
            assertFalse(t.hasRole(roles[r], me), "the deployer keeps a timelock role");
            if (r < 3) assertTrue(t.hasRole(roles[r], d.safe));
        }
        assertFalse(t.hasRole(roles[3], d.safe));
        assertTrue(t.hasRole(roles[3], address(t)));
        assertEq(ISafe(d.safe).getThreshold(), 2);
        assertEq(ISafe(d.safe).getOwners().length, 3);

        for (uint256 i; i < n.length; i++) {
            address want = address(d.admin) != address(0) && i < 2 ? address(d.admin) : address(t);
            assertEq(IOwned(d.moved[i]).owner(), want, n[i]);
            vm.prank(me);
            vm.expectRevert();
            IOwned(d.moved[i]).transferOwnership(me);
        }
    }

    function test_elysium() public {
        _fork("ELYSIUM_RPC_URL");
        (HandOverV2.Done memory d,) = _handOver();
        assertEq(d.safe, V1_SAFE, "V1's Safe is reused");
        assertEq(address(d.admin), address(0));
    }

    function test_hyperevm() public {
        _fork("HYPEREVM_RPC_URL");
        (HandOverV2.Done memory d, address me) = _handOver();
        assertEq(d.safe, V1_SAFE, "V1's signers in V1's order give V1's Safe address");
        OutcomeAdmin a = d.admin;
        MarketRegistry reg = a.registry();
        OutcomeDesk desk = a.desk();
        assertEq(a.lister(), me);

        // the lister lists one outcome as the next id, exactly as 402 was listed by hand
        uint32 outcome = 62208;
        vm.prank(me);
        uint32 id = a.list(outcome);
        assertEq(id, 403);
        MarketRegistry.Market memory got = reg.market(id);
        MarketRegistry.Market memory ref = reg.market(402);
        uint64 yes = 100_000_000 + 10 * uint64(outcome);
        assertEq(got.asset, address(uint160(0x20) << 152 | uint160(yes)));
        ref.asset = got.asset;
        assertEq(abi.encode(got), abi.encode(ref), "the template differs from market 402");
        OutcomeDesk.Outcome memory o = desk.outcomes(id);
        OutcomeDesk.Outcome memory oRef = desk.outcomes(402);
        assertEq(o.outcome, outcome);
        assertEq(o.shareWei, oRef.shareWei);
        assertEq(o.settleFeeBps, oRef.settleFeeBps);
        assertEq(o.coreToken[0], yes);
        assertEq(o.coreToken[1], yes + 1);

        // and nothing else
        vm.prank(me);
        vm.expectRevert(OutcomeAdmin.TooSoon.selector);
        a.list(62209);
        vm.warp(block.timestamp + 1 days);
        vm.startPrank(me);
        vm.expectRevert(OutcomeAdmin.AlreadyListed.selector);
        a.list(outcome);
        vm.expectRevert(OutcomeAdmin.AlreadyListed.selector);
        a.list(oRef.outcome);
        vm.expectRevert(OutcomeAdmin.NotTimelock.selector);
        a.exec(address(reg), abi.encodeCall(MarketRegistry.setGuardian, (me)));
        vm.expectRevert(OutcomeAdmin.NotTimelock.selector);
        a.setLister(address(0xBEEF));
        vm.stopPrank();
        vm.prank(d.safe);
        vm.expectRevert(OutcomeAdmin.NotLister.selector);
        a.list(62209);

        // the Safe changes anything through the timelock, after 48 hours
        TimelockController t = d.timelock;
        bytes memory call = abi.encodeCall(OutcomeAdmin.exec, (address(reg), abi.encodeCall(MarketRegistry.setGuardian, (address(0xBEEF)))));
        vm.prank(d.safe);
        t.schedule(address(a), 0, call, bytes32(0), bytes32(0), 48 hours);
        vm.prank(d.safe);
        vm.expectRevert();
        t.execute(address(a), 0, call, bytes32(0), bytes32(0));
        vm.warp(block.timestamp + 48 hours);
        vm.prank(d.safe);
        t.execute(address(a), 0, call, bytes32(0), bytes32(0));
        assertEq(reg.guardian(), address(0xBEEF));
    }
}

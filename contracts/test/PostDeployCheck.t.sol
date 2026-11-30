// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {PostDeployCheck} from "../script/PostDeployCheck.s.sol";
import {AuctionPool} from "../src/AuctionPool.sol";
import {ScreeningGate} from "../src/ScreeningGate.sol";
import {Market, Markets} from "../script/Markets.sol";
import {MirroredFeed, PriceMirror, PriceRelay} from "../src/PriceFeeds.sol";
import {MockToken} from "./mocks/MockToken.sol";

/// Stands in for a Safe: its owners and threshold.
contract MockSafe {
    address[] internal owners;
    uint256 public getThreshold;

    constructor(address[] memory owners_, uint256 threshold) {
        owners = owners_;
        getThreshold = threshold;
    }

    function getOwners() external view returns (address[] memory) {
        return owners;
    }

    function execute(address to, bytes calldata data) external {
        (bool ok, bytes memory ret) = to.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

/// Deploy.s.sol's own `deploy` (the Elysium tokens replaced by local stand-ins at the same addresses, a first relayed
/// round delivered) passes the post-deploy check, and planted misconfigurations fail it. The HyperEVM side (PriceRelay
/// over stand-in Chainlink feeds and Inbox) passes the relay check.
contract PostDeployCheckTest is Test {
    PostDeployCheck checker;
    Deploy deployer;
    Deploy.Deployed d;
    MockSafe safe;
    string json;
    address operator = makeAddr("operator");
    address relayDeployer = makeAddr("relayDeployer");
    address[] signers;

    Market[] m;

    function setUp() public {
        vm.warp(1_790_000_000);
        Market[] memory list = Markets.list();
        for (uint256 i; i < list.length; i++) {
            m.push(list[i]);
            deployCodeTo("MockToken.sol:MockToken", abi.encode(list[i].symbol, list[i].decimals), list[i].token);
        }
        deployCodeTo("MockToken.sol:MockToken", abi.encode("USDC", uint8(6)), Markets.USDC);
        signers = [makeAddr("signer1"), makeAddr("signer2"), makeAddr("signer3")];
        safe = new MockSafe(signers, 2);

        checker = new PostDeployCheck();
        deployer = new Deploy();
        Deploy.Config memory c;
        c.deployer = address(deployer);
        c.operator = operator;
        c.feeOwner = bytes32(uint256(1));
        c.safe = address(safe);
        c.relay = vm.computeCreateAddress(relayDeployer, 0);
        d = deployer.deploy(c);
        _deliverRound(100e8);

        string memory f;
        string memory t;
        MirroredFeed[] memory feeds = d.mirror.feeds();
        for (uint256 i; i < m.length; i++) {
            f = vm.serializeAddress("feeds", m[i].symbol, address(feeds[i]));
            t = vm.serializeAddress("tokens", m[i].symbol, m[i].token);
        }
        f = vm.serializeAddress("feeds", "USDC", address(feeds[m.length]));
        t = vm.serializeAddress("tokens", "USDC", Markets.USDC);
        vm.serializeAddress("d", "operator", operator);
        vm.serializeAddress("d", "deployer", address(deployer));
        vm.serializeBytes32("d", "feeOwner", c.feeOwner);
        vm.serializeAddress("d", "owner", address(d.timelock));
        vm.serializeAddress("d", "safe", address(safe));
        vm.serializeAddress("d", "safeSigners", signers);
        vm.serializeAddress("d", "AuctionPool", address(d.pool));
        vm.serializeAddress("d", "PrintRegistry", address(d.prints));
        vm.serializeAddress("d", "RfqDesk", address(d.desk));
        vm.serializeAddress("d", "ScreeningGate", address(d.gate));
        vm.serializeAddress("d", "DisclosureRegistry", address(d.disclosure));
        vm.serializeAddress("d", "PriceMirror", address(d.mirror));
        vm.serializeAddress("d", "PriceRelay", d.relay);
        vm.serializeString("d", "feeds", f);
        json = vm.serializeString("d", "tokens", t);
    }

    /// A relayed round for every feed, as the relay's ticket delivers it.
    function _deliverRound(int256 answer) internal {
        uint256 n = d.mirror.feeds().length;
        int256[] memory a = new int256[](n);
        uint256[] memory at = new uint256[](n);
        for (uint256 i; i < n; i++) (a[i], at[i]) = (answer, block.timestamp);
        address sender = d.mirror.relayAlias();
        vm.prank(sender);
        d.mirror.update(a, at);
    }

    function test_the_relay_passes_its_check() public {
        (address[] memory feeds, string[] memory names) = Markets.relayed();
        for (uint256 i; i < feeds.length; i++) {
            deployCodeTo("MockAggregator.sol:MockAggregator", abi.encode(names[i], address(this), int256(100e8)), feeds[i]);
        }
        deployCodeTo("PriceFeeds.t.sol:MockInbox", "", address(Markets.INBOX));
        vm.prank(relayDeployer);
        PriceRelay relay = new PriceRelay(Markets.INBOX, address(d.mirror), feeds);
        assertEq(address(relay), d.relay, "the mirror trusts the relay's address before it exists");
        checker.checkRelay(json);

        vm.prank(relayDeployer);
        new PriceRelay(Markets.INBOX, makeAddr("elsewhere"), feeds); // the deployer's next relay is not the trusted one
        string memory other = vm.serializeAddress("d", "PriceRelay", vm.computeCreateAddress(relayDeployer, 1));
        vm.expectRevert(bytes("relay check FAILED: 1 problem(s)"));
        checker.checkRelay(other);
    }

    function test_a_mirror_without_a_round_fails() public {
        Deploy.Config memory c;
        c.deployer = address(deployer);
        c.operator = operator;
        c.feeOwner = bytes32(uint256(1));
        c.safe = address(safe);
        c.relay = makeAddr("relay");
        PriceMirror fresh = deployer.deploy(c).mirror;
        assertEq(fresh.feeds().length, m.length + 1);
        MirroredFeed first = fresh.feeds()[0];
        vm.expectRevert(MirroredFeed.NoPrice.selector);
        first.latestRoundData();
    }

    function test_the_deploy_script_passes_the_check() public {
        checker.check(json);
        assertEq(d.pool.owner(), address(d.timelock));
        assertEq(d.timelock.getMinDelay(), 48 hours);
    }

    /// The owner powers now take 48 hours through the Safe: nobody else can queue them, and they wait out the delay.
    function test_owner_changes_go_through_the_safe_and_wait_48_hours() public {
        vm.prank(operator);
        vm.expectRevert(AuctionPool.NotOwner.selector);
        d.pool.setDepositsPaused(true);

        bytes memory call = abi.encodeCall(AuctionPool.setDepositsPaused, (true));
        bytes memory schedule = abi.encodeCall(TimelockController.schedule, (address(d.pool), 0, call, bytes32(0), bytes32(0), 48 hours));
        vm.expectRevert(); // the operator is not a proposer
        vm.prank(operator);
        d.timelock.schedule(address(d.pool), 0, call, bytes32(0), bytes32(0), 48 hours);
        vm.expectRevert(); // shorter than the delay
        safe.execute(address(d.timelock), abi.encodeCall(TimelockController.schedule, (address(d.pool), 0, call, bytes32(0), bytes32(0), 1 hours)));

        safe.execute(address(d.timelock), schedule);
        bytes memory execute = abi.encodeCall(TimelockController.execute, (address(d.pool), 0, call, bytes32(0), bytes32(0)));
        vm.expectRevert(); // not ready yet
        safe.execute(address(d.timelock), execute);
        vm.warp(block.timestamp + 48 hours);
        safe.execute(address(d.timelock), execute);
        assertTrue(d.pool.depositsPaused());
    }

    function test_a_paused_pool_fails() public {
        vm.prank(address(d.timelock));
        d.pool.setDepositsPaused(true);
        vm.expectRevert(bytes("post-deploy check FAILED: 1 problem(s)"));
        checker.check(json);
    }

    function test_a_pending_owner_and_a_dropped_scheduler_fail() public {
        vm.startPrank(address(d.timelock));
        d.pool.transferOwnership(makeAddr("stranger"));
        d.pool.setScheduler(operator, false);
        d.gate.setPoster(makeAddr("stranger"));
        vm.stopPrank();
        vm.expectRevert(bytes("post-deploy check FAILED: 3 problem(s)"));
        checker.check(json);
    }

    function test_a_shorter_delay_or_a_kept_deployer_role_fails() public {
        vm.startPrank(address(d.timelock));
        d.timelock.updateDelay(1 hours);
        d.timelock.grantRole(d.timelock.PROPOSER_ROLE(), address(deployer));
        vm.stopPrank();
        vm.expectRevert(bytes("post-deploy check FAILED: 2 problem(s)"));
        checker.check(json);
    }

    function test_a_stale_limit_or_delisted_market_fails() public {
        vm.startPrank(address(d.timelock));
        MirroredFeed[] memory feeds = d.mirror.feeds();
        d.pool.setMarket(m[0].token, address(feeds[0]), Markets.unitOf(m[0].decimals), false, 500, Markets.MAX_AGE); // delisted
        d.pool.setMarket(Markets.USDC, address(feeds[m.length]), 1, false, 0, 1 hours); // a 24-hour-heartbeat feed under a 1-hour limit
        vm.stopPrank();
        vm.expectRevert(bytes("post-deploy check FAILED: 2 problem(s)"));
        checker.check(json);
    }

    function test_association_not_required_fails() public {
        vm.prank(address(d.timelock));
        d.gate.setAssociationRequired(false);
        vm.expectRevert(bytes("post-deploy check FAILED: 1 problem(s)"));
        checker.check(json);
    }

    function test_wrong_fee_settings_a_lowered_lock_or_a_blocked_operator_fail() public {
        vm.startPrank(address(d.timelock));
        d.pool.setFee(bytes32(uint256(2)), 5); // fee notes to another key
        d.pool.setDepositFee(makeAddr("stranger"), 1); // paid to someone other than the operator
        d.pool.setMinLock(m[0].token, 1); // below Deploy.s.sol's
        address[] memory who = new address[](1);
        who[0] = operator;
        d.gate.setBlocked(who, true);
        vm.stopPrank();
        vm.expectRevert(bytes("post-deploy check FAILED: 4 problem(s)"));
        checker.check(json);
    }

    function test_a_missing_guardian_fails() public {
        vm.prank(address(d.timelock));
        d.pool.setGuardian(address(0));
        vm.expectRevert(bytes("post-deploy check FAILED: 1 problem(s)"));
        checker.check(json);
    }

    /// The verifiers' linked libraries hold verification logic: other code at a linked address fails the check.
    function test_a_swapped_verifier_library_fails() public {
        bytes memory code = address(d.pool.depositVerifier()).code;
        string memory art = vm.readFile(string.concat(vm.projectRoot(), "/out/DepositVerifier.sol/HonkVerifier.json"));
        string[] memory files = vm.parseJsonKeys(art, ".deployedBytecode.linkReferences");
        string[] memory libs = vm.parseJsonKeys(art, string.concat(".deployedBytecode.linkReferences['", files[0], "']"));
        uint256 start = vm.parseJsonUint(art, string.concat(".deployedBytecode.linkReferences['", files[0], "'].", libs[0], "[0].start"));
        uint160 lib;
        for (uint256 k; k < 20; k++) lib = (lib << 8) | uint160(uint8(code[start + k]));
        vm.etch(address(lib), address(d.gate).code);
        vm.expectRevert();
        checker.check(json);
    }

    function test_other_bytecode_at_a_manifest_address_fails() public {
        vm.etch(vm.parseJsonAddress(json, ".DisclosureRegistry"), address(d.gate).code);
        vm.expectRevert();
        checker.check(json);
    }
}

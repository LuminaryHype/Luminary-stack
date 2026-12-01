// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {Market, Markets} from "../script/Markets.sol";
import {PostDeployCheck} from "../script/PostDeployCheck.s.sol";
import {AuctionPool} from "../src/AuctionPool.sol";
import {IPriceFeed, IPrintRegistry} from "../src/Interfaces.sol";
import {MirroredFeed, PriceMirror, PriceRelay} from "../src/PriceFeeds.sol";
import {PrintRegistry} from "../src/PrintRegistry.sol";
import {RecordingVerifier} from "./AuctionPool.t.sol";

interface IToken {
    function decimals() external view returns (uint8);
}

/// Against the live chains. Elysium mainnet (FORK_RPC_URL): the real bridged tokens, the real Safe factory. HyperEVM
/// mainnet (RELAY_FORK_RPC_URL): the real Chainlink feeds and Elysium's real Inbox. Each test is skipped without its RPC.
contract ForkTest is Test {
    function _fork(string memory name, uint256 chainId) internal {
        string memory rpc = vm.envOr(name, string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        // a few blocks behind the head: public RPCs are load-balanced, and a node that has not seen the newest block yet
        // answers "invalid block height" for it
        bytes memory raw = vm.rpc(rpc, "eth_blockNumber", "[]");
        uint256 head;
        for (uint256 i; i < raw.length; i++) head = (head << 8) | uint8(raw[i]);
        vm.createSelectFork(rpc, head - 32);
        if (block.chainid != chainId) vm.skip(true);
    }

    /// A relayed round for every feed, as the relay's ticket delivers it.
    function _deliver(PriceMirror mirror, int256[] memory answers) internal {
        uint256[] memory at = new uint256[](answers.length);
        for (uint256 i; i < at.length; i++) at[i] = block.timestamp;
        address sender = mirror.relayAlias();
        vm.prank(sender);
        mirror.update(answers, at);
    }

    function test_the_live_tokens_have_the_market_decimals() public {
        _fork("FORK_RPC_URL", Markets.ELYSIUM);
        Market[] memory m = Markets.list();
        for (uint256 i; i < m.length; i++) assertEq(IToken(m[i].token).decimals(), m[i].decimals, m[i].symbol);
        assertEq(IToken(Markets.USDC).decimals(), 6);
    }

    /// The relay reads the real Chainlink feeds (fresh, 8 decimals) and opens a ticket through Elysium's real Inbox.
    function test_the_relay_opens_a_ticket_on_hyperevm() public {
        _fork("RELAY_FORK_RPC_URL", Markets.HYPEREVM);
        (address[] memory feeds,) = Markets.relayed();
        PriceRelay relay = new PriceRelay(Markets.INBOX, makeAddr("mirror"), feeds);
        (int256[] memory answers, uint256[] memory at) = abi.decode(_args(relay.payload()), (int256[], uint256[]));
        for (uint256 i; i < feeds.length; i++) {
            assertGt(answers[i], 0);
            assertLe(block.timestamp - at[i], 25 hours, "inside the mirror's staleness limit");
        }
        uint256 price = relay.cost(300_000, 1 gwei);
        address keeper = makeAddr("keeper");
        vm.deal(keeper, 1 ether);
        vm.prank(keeper);
        relay.relay{value: price}(300_000, 1 gwei);
    }

    /// Deploy.s.sol end to end on an Elysium fork: the real Safe factory makes the 2-of-3 Safe, the timelock takes
    /// ownership, a first relayed round lands, the post-deploy check passes against the manifest it writes, and an
    /// auction pins at the mirrored prices.
    function test_the_deploy_script_passes_the_post_deploy_check_on_elysium() public {
        _fork("FORK_RPC_URL", Markets.ELYSIUM);
        Deploy deployer = new Deploy();
        PostDeployCheck checker = new PostDeployCheck();
        Deploy.Config memory c;
        c.deployer = address(deployer);
        c.operator = makeAddr("operator");
        c.feeOwner = bytes32(uint256(1));
        c.relay = makeAddr("relay");
        c.signers = new address[](3);
        c.signers[0] = makeAddr("signer1");
        c.signers[1] = makeAddr("signer2");
        c.signers[2] = makeAddr("signer3");
        Deploy.Deployed memory d = deployer.deploy(c);
        int256[] memory answers = new int256[](5);
        (answers[0], answers[1], answers[2], answers[3], answers[4]) = (60_000e8, 1_650e8, 72e8, 66e8, 0.9999e8);
        _deliver(d.mirror, answers);
        checker.check(deployer.manifest(c, d, block.number));
        assertEq(d.pool.owner(), address(d.timelock));
    }

    /// The pin reads the mirrored rounds: it pins at the relayed Chainlink answer inside the 25-hour limit and voids
    /// past it.
    function test_an_auction_of_a_live_token_pins_at_the_mirrored_price() public {
        _fork("FORK_RPC_URL", Markets.ELYSIUM);
        (, string[] memory names) = Markets.relayed();
        PriceMirror mirror = new PriceMirror(makeAddr("relay"), names);
        MirroredFeed[] memory feeds = mirror.feeds();
        RecordingVerifier v = new RecordingVerifier();
        PrintRegistry registry = new PrintRegistry();
        AuctionPool pool = new AuctionPool(address(this), AuctionPool.Verifiers(v, v, v, v, v, v), IPrintRegistry(address(registry)), bytes32(uint256(1)), 5);
        registry.setWriter(address(pool));
        pool.setScheduler(address(this), true);
        Market memory btc = Markets.list()[0];
        pool.setMarket(btc.token, address(feeds[0]), Markets.unitOf(btc.decimals), true, Markets.CAP_BPS, Markets.MAX_AGE);
        pool.setMarket(Markets.USDC, address(feeds[4]), 1, false, 0, Markets.MAX_AGE);
        int256[] memory answers = new int256[](5);
        (answers[0], answers[1], answers[2], answers[3], answers[4]) = (60_000e8, 1_650e8, 72e8, 66e8, 0.9999e8);
        _deliver(mirror, answers);

        uint256 a = pool.schedule(btc.token, Markets.USDC, AuctionPool.Kind.CLOSE, uint64(block.timestamp + 1));
        uint256 b = pool.schedule(btc.token, Markets.USDC, AuctionPool.Kind.CLOSE, uint64(block.timestamp + 26 hours));
        for (uint256 id = a; id <= b; id++) {
            AuctionPool.Placement memory p;
            p.root = pool.EMPTY_ROOT();
            p.nullifier = bytes32(100 + id);
            p.change = bytes32(200 + id);
            p.commitment = bytes32(300 + id);
            pool.placeOrder(id, p, "", "");
        }
        vm.warp(block.timestamp + 1);
        pool.pin(a);
        assertFalse(pool.auctions(a).voided);
        assertEq(pool.auctions(a).refUsd, 60_000e6);
        assertEq(pool.auctions(a).quoteUsd, 0.9999e6);

        vm.warp(block.timestamp + 26 hours); // no newer round relayed
        pool.pin(b);
        assertTrue(pool.auctions(b).voided, "a round past the limit voids");
    }

    /// The arguments of an abi.encodeCall payload (its selector dropped).
    function _args(bytes memory call) internal pure returns (bytes memory out) {
        out = new bytes(call.length - 4);
        for (uint256 i; i < out.length; i++) out[i] = call[i + 4];
    }

    function test_the_live_feed_answers_through_the_interface() public {
        _fork("RELAY_FORK_RPC_URL", Markets.HYPEREVM);
        (address[] memory feeds,) = Markets.relayed();
        for (uint256 i; i < feeds.length; i++) {
            (, int256 answer,,,) = IPriceFeed(feeds[i]).latestRoundData();
            assertGt(answer, 0);
        }
    }
}

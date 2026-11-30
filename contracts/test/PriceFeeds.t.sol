// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IInbox, MirroredFeed, PriceMirror, PriceRelay} from "../src/PriceFeeds.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";

/// Stands in for Elysium's Inbox on HyperEVM: records the ticket, charges a flat submission fee.
contract MockInbox is IInbox {
    address public to;
    uint256 public value;
    uint256 public submission;
    address public refund;
    uint256 public gasLimit;
    uint256 public maxFeePerGas;
    bytes public data;

    function createRetryableTicket(address to_, uint256 l2CallValue, uint256 maxSubmissionCost, address excessFeeRefundAddress, address, uint256 gasLimit_, uint256 maxFeePerGas_, bytes calldata data_)
        external
        payable
        returns (uint256)
    {
        require(l2CallValue == 0 && msg.value >= maxSubmissionCost + gasLimit_ * maxFeePerGas_, "inbox: underpaid");
        (to, value, submission, refund, gasLimit, maxFeePerGas, data) = (to_, msg.value, maxSubmissionCost, excessFeeRefundAddress, gasLimit_, maxFeePerGas_, data_);
        return 7;
    }

    function calculateRetryableSubmissionFee(uint256 dataLength, uint256) external pure returns (uint256) {
        return 1_000 * (dataLength + 1_400);
    }
}

contract PriceFeedsTest is Test {
    MockInbox inbox;
    MockAggregator btc;
    MockAggregator usdc;
    PriceRelay relay;
    PriceMirror mirror;
    address keeper = makeAddr("keeper");

    function setUp() public {
        vm.warp(1_790_000_000);
        inbox = new MockInbox();
        btc = new MockAggregator("BTC / USD", address(this), 60_000e8);
        usdc = new MockAggregator("USDC / USD", address(this), 0.9999e8);
        // the relay's address is known before it exists (the deploy predicts it from the HyperEVM deployer's nonce)
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        string[] memory names = new string[](2);
        (names[0], names[1]) = ("BTC / USD", "USDC / USD");
        mirror = new PriceMirror(predicted, names);
        address[] memory feeds = new address[](2);
        (feeds[0], feeds[1]) = (address(btc), address(usdc));
        relay = new PriceRelay(inbox, address(mirror), feeds);
        assertEq(address(relay), predicted);
        vm.deal(keeper, 1 ether);
    }

    function _feed(uint256 i) internal view returns (MirroredFeed) {
        return mirror.feeds()[i];
    }

    /// The ticket as Elysium executes it: from the relay's alias, the call the relay encoded.
    function _deliver() internal {
        (address sender, bytes memory data) = (mirror.relayAlias(), inbox.data());
        vm.prank(sender);
        (bool ok, bytes memory ret) = address(mirror).call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    function test_relays_every_feed_and_the_mirror_serves_chainlink_rounds() public {
        uint256 price = relay.cost(300_000, 1 gwei);
        vm.prank(keeper);
        assertEq(relay.relay{value: price}(300_000, 1 gwei), 7);
        assertEq(inbox.to(), address(mirror));
        assertEq(inbox.refund(), keeper, "unused fees go back to the caller");
        assertEq(inbox.value(), price);
        assertEq(mirror.relayAlias(), address(uint160(address(relay)) + uint160(0x1111000000000000000000000000000000001111)));

        MirroredFeed btcFeed = _feed(0);
        vm.expectRevert(MirroredFeed.NoPrice.selector);
        btcFeed.latestRoundData();
        _deliver();
        (, int256 answer,, uint256 updatedAt,) = _feed(0).latestRoundData();
        assertEq(answer, 60_000e8);
        assertEq(updatedAt, 1_790_000_000, "Chainlink's round time, not the delivery's");
        (, answer,,,) = _feed(1).latestRoundData();
        assertEq(answer, 0.9999e8);
        assertEq(_feed(0).decimals(), 8);
        assertEq(_feed(0).description(), "BTC / USD");
    }

    function test_only_the_relays_alias_updates() public {
        int256[] memory a = new int256[](2);
        uint256[] memory t = new uint256[](2);
        (a[0], a[1], t[0], t[1]) = (1e8, 1e8, block.timestamp, block.timestamp);
        vm.expectRevert(PriceMirror.NotRelay.selector);
        mirror.update(a, t);
        vm.prank(address(relay)); // the unaliased address is not the ticket's sender
        vm.expectRevert(PriceMirror.NotRelay.selector);
        mirror.update(a, t);
        (address sender, MirroredFeed feed) = (mirror.relayAlias(), _feed(0));
        vm.prank(sender);
        vm.expectRevert(MirroredFeed.NotMirror.selector);
        feed.set(1e8, block.timestamp);
        vm.prank(sender);
        vm.expectRevert(PriceMirror.BadUpdate.selector);
        mirror.update(new int256[](1), new uint256[](1));
    }

    function test_a_late_ticket_cannot_roll_a_price_back() public {
        uint256 price = relay.cost(300_000, 1 gwei);
        vm.prank(keeper);
        relay.relay{value: price}(300_000, 1 gwei);
        bytes memory older = inbox.data();
        vm.warp(block.timestamp + 600);
        btc.push(61_000e8);
        vm.prank(keeper);
        relay.relay{value: price}(300_000, 1 gwei);
        _deliver(); // the newer ticket lands first
        address sender = mirror.relayAlias();
        vm.prank(sender);
        (bool ok,) = address(mirror).call(older);
        assertTrue(ok);
        (, int256 answer,, uint256 updatedAt,) = _feed(0).latestRoundData();
        assertEq(answer, 61_000e8);
        assertEq(updatedAt, 1_790_000_600);
        (, answer,,,) = _feed(1).latestRoundData();
        assertEq(answer, 0.9999e8, "USDC kept its only round");
    }

    function test_rejects_non_positive_answers_and_underpaid_tickets() public {
        int256[] memory a = new int256[](2);
        uint256[] memory t = new uint256[](2);
        (a[0], a[1], t[0], t[1]) = (0, -1, block.timestamp, block.timestamp);
        (address sender, MirroredFeed feed) = (mirror.relayAlias(), _feed(0));
        vm.prank(sender);
        mirror.update(a, t);
        vm.expectRevert(MirroredFeed.NoPrice.selector);
        feed.latestRoundData();

        uint256 price = relay.cost(300_000, 1 gwei);
        vm.prank(keeper);
        vm.expectRevert(PriceRelay.Underpaid.selector);
        relay.relay{value: price - 1}(300_000, 1 gwei);
    }

    function test_bad_construction_reverts() public {
        vm.expectRevert(PriceRelay.NoFeeds.selector);
        new PriceRelay(inbox, address(mirror), new address[](0));
        vm.expectRevert(PriceMirror.BadUpdate.selector);
        new PriceMirror(address(0), new string[](1));
    }
}

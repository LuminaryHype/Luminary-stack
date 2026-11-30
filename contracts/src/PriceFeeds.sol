// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPriceFeed} from "./Interfaces.sol";

// Chainlink prices for Elysium, which has no oracle of its own. Elysium is an Arbitrum Orbit chain whose parent chain is
// HyperEVM, where Chainlink runs BTC, ETH, SOL, HYPE and USDC feeds (8 decimals, 0.5% deviation, 24 h heartbeat).
//   HyperEVM  PriceRelay.relay() (permissionless) reads every feed's latest round and sends them all to Elysium in one
//             retryable ticket through Elysium's Inbox.
//   Elysium   PriceMirror.update() accepts them only from the relay's aliased address (the bridge's proof of origin),
//             keeps a round only when it is newer than the one held, and each MirroredFeed serves its asset's round in
//             the AggregatorV3 shape AuctionPool reads, with Chainlink's own updatedAt: the pool's staleness limit
//             counts the relay's lag too.
// Nobody can make the mirror hold a price Chainlink did not publish: the relay only forwards what the feeds return,
// and anyone can relay or redeem a ticket. A delayed or reordered ticket cannot roll a price back.

/// The Arbitrum Inbox calls the relay makes (the native-token Inbox: fees are paid in the parent chain's coin, HYPE).
interface IInbox {
    function createRetryableTicket(
        address to,
        uint256 l2CallValue,
        uint256 maxSubmissionCost,
        address excessFeeRefundAddress,
        address callValueRefundAddress,
        uint256 gasLimit,
        uint256 maxFeePerGas,
        bytes calldata data
    ) external payable returns (uint256);

    function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) external view returns (uint256);
}

/// @title PriceRelay (HyperEVM)
/// @notice Sends the latest round of each Chainlink feed to the PriceMirror on Elysium. Permissionless: the caller pays
/// the ticket and gets every unused fee back on Elysium.
contract PriceRelay {
    IInbox public immutable inbox;
    address public immutable mirror; // the PriceMirror on Elysium
    address[] internal _feeds;

    event Relayed(uint256 indexed ticket, address indexed caller);

    error NoFeeds();
    error Underpaid();

    constructor(IInbox inbox_, address mirror_, address[] memory feeds_) {
        if (feeds_.length == 0 || address(inbox_) == address(0) || mirror_ == address(0)) revert NoFeeds();
        inbox = inbox_;
        mirror = mirror_;
        _feeds = feeds_;
    }

    function feeds() external view returns (address[] memory) {
        return _feeds;
    }

    /// The call the ticket makes on Elysium: every feed's latest (answer, updatedAt).
    function payload() public view returns (bytes memory) {
        uint256 n = _feeds.length;
        int256[] memory answers = new int256[](n);
        uint256[] memory updatedAts = new uint256[](n);
        for (uint256 i; i < n; i++) {
            (, answers[i],, updatedAts[i],) = IPriceFeed(_feeds[i]).latestRoundData();
        }
        return abi.encodeCall(PriceMirror.update, (answers, updatedAts));
    }

    /// The HYPE a ticket with this L2 gas limit and fee cap costs (unused fees come back on Elysium).
    function cost(uint256 gasLimit, uint256 maxFeePerGas) public view returns (uint256) {
        return inbox.calculateRetryableSubmissionFee(payload().length, 0) + gasLimit * maxFeePerGas;
    }

    /// Sends the latest rounds to the mirror. msg.value pays the ticket: at least cost(gasLimit, maxFeePerGas).
    function relay(uint256 gasLimit, uint256 maxFeePerGas) external payable returns (uint256 ticket) {
        bytes memory data = payload();
        uint256 submission = inbox.calculateRetryableSubmissionFee(data.length, 0);
        if (msg.value < submission + gasLimit * maxFeePerGas) revert Underpaid();
        ticket = inbox.createRetryableTicket{value: msg.value}(mirror, 0, submission, msg.sender, msg.sender, gasLimit, maxFeePerGas, data);
        emit Relayed(ticket, msg.sender);
    }
}

/// @title PriceMirror (Elysium)
/// @notice Holds the relayed Chainlink rounds; deploys one MirroredFeed per relayed feed, in the relay's order.
contract PriceMirror {
    /// Arbitrum's L1→L2 alias offset: a parent-chain contract's calls arrive from its address plus this.
    uint160 internal constant ALIAS_OFFSET = uint160(0x1111000000000000000000000000000000001111);

    address public immutable relay; // the PriceRelay on HyperEVM
    address public immutable relayAlias; // the sender its tickets arrive from
    MirroredFeed[] internal _feeds;

    event Updated(uint256 indexed index, int256 answer, uint256 updatedAt);

    error NotRelay();
    error BadUpdate();

    constructor(address relay_, string[] memory descriptions) {
        if (relay_ == address(0) || descriptions.length == 0) revert BadUpdate();
        relay = relay_;
        unchecked {
            relayAlias = address(uint160(relay_) + ALIAS_OFFSET);
        }
        for (uint256 i; i < descriptions.length; i++) {
            _feeds.push(new MirroredFeed(descriptions[i]));
        }
    }

    function feeds() external view returns (MirroredFeed[] memory) {
        return _feeds;
    }

    /// From the relay's ticket only. A round older than (or as old as) the one held, or non-positive, is skipped.
    function update(int256[] calldata answers, uint256[] calldata updatedAts) external {
        if (msg.sender != relayAlias) revert NotRelay();
        if (answers.length != _feeds.length || updatedAts.length != _feeds.length) revert BadUpdate();
        for (uint256 i; i < answers.length; i++) {
            if (_feeds[i].set(answers[i], updatedAts[i])) emit Updated(i, answers[i], updatedAts[i]);
        }
    }
}

/// @title MirroredFeed (Elysium)
/// @notice One relayed Chainlink feed in the AggregatorV3 shape (8 decimals), with Chainlink's own round time.
contract MirroredFeed is IPriceFeed {
    address public immutable mirror;
    string public description;
    int192 internal _answer;
    uint64 internal _updatedAt;

    error NotMirror();
    error NoPrice();

    constructor(string memory description_) {
        mirror = msg.sender;
        description = description_;
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    /// Takes a round newer than the one held with a positive answer; returns whether it did.
    function set(int256 answer, uint256 updatedAt) external returns (bool) {
        if (msg.sender != mirror) revert NotMirror();
        if (answer <= 0 || answer > type(int192).max || updatedAt <= _updatedAt || updatedAt > type(uint64).max) return false;
        (_answer, _updatedAt) = (int192(answer), uint64(updatedAt));
        return true;
    }

    /// Reverts until a first round arrives (AuctionPool then treats the price as stale).
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        if (_updatedAt == 0) revert NoPrice();
        return (0, _answer, _updatedAt, _updatedAt, 0);
    }
}

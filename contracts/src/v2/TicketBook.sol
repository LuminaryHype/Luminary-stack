// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MarketRegistry} from "./MarketRegistry.sol";
import {RefReader} from "./RefReader.sol";

/// The funding indexes a liquidation snapshots (TicketDesk).
interface IFundingSource {
    function paid(uint32 market) external view returns (uint128[2] memory);
}

/// @title TicketBook (Luminary V2, HyperEVM)
/// @notice Liquidation buckets of leveraged positions (circuits_v2/notes/src/tickets.nr): Capped Tickets and margin
/// perps. Each market has a fixed price grid and maintenance margin (0 for tickets); a position's bucket is the grid
/// edge at its maintenance level (one step early at most). A liquidation records the price and the funding indexes, so
/// the owner of a liquidated position can later claim what was left of it (ticket_claim). A bucket is
/// public as (market, long, bucket) with a generation: tickets opened in a generation are alive until the bucket is
/// liquidated, which bumps the generation. Ticket proofs take the generation as a public input, so a ticket of a
/// liquidated generation can never be closed for value.
///   liquidate — anyone, the moment RefReader's reference reaches the edge (at or below it for longs, at or above it for
///               shorts). The reference must be readable and agree with the mark (RefReader), so a price nobody can
///               trust liquidates nothing. Unwinding the hedge of the dead tickets is the hedge keeper's job (CoreDesk);
///               an error there is the Reserve's loss, never a ticket holder's.
contract TicketBook {
    MarketRegistry public immutable registry;
    RefReader public immutable ref;

    address public owner;
    address public pendingOwner;

    struct Liquidation {
        uint64 px; // micro-USD; 0 = never liquidated
        uint128 paidLong;
        uint128 paidShort;
    }

    uint16 public constant MAX_MM_BPS = 2000;

    mapping(uint32 market => uint128) public stepOf; // grid step in micro-USD, fixed once set
    mapping(uint32 market => uint16) public mmOf; // maintenance margin in bps, fixed with the step
    mapping(uint32 market => mapping(bool long => mapping(uint128 bucket => uint32))) public generation;
    mapping(uint32 market => mapping(bool long => mapping(uint128 bucket => mapping(uint32 gen => Liquidation)))) internal _liquidations;
    IFundingSource public fundingSource; // set once

    event StepSet(uint32 indexed market, uint256 step, uint256 mmBps);
    event FundingSourceSet(address source);
    event Liquidated(uint32 indexed market, bool long, uint128 indexed bucket, uint32 deadGeneration, uint256 px);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error ZeroAddress();
    error BadMarket();
    error AlreadySet();
    error NoPrice();
    error NotCrossed();

    constructor(address owner_, MarketRegistry registry_, RefReader ref_) {
        if (owner_ == address(0) || address(registry_) == address(0) || address(ref_) == address(0)) revert ZeroAddress();
        owner = owner_;
        registry = registry_;
        ref = ref_;
        emit OwnershipTransferred(address(0), owner_);
    }

    /// @notice Set `market`'s grid step (micro-USD) and maintenance margin, once: buckets already written against them
    /// never move. Ticket markets have no maintenance (they are liquidated at zero); perp markets 0.01% to 20%.
    function setStep(uint32 market, uint128 step, uint16 mmBps) external {
        if (msg.sender != owner) revert NotOwner();
        MarketRegistry.Kind kind = registry.market(market).kind;
        bool ok = kind == MarketRegistry.Kind.Ticket ? mmBps == 0 : kind == MarketRegistry.Kind.Perp && mmBps != 0 && mmBps <= MAX_MM_BPS;
        if (!ok || step == 0) revert BadMarket();
        if (stepOf[market] != 0) revert AlreadySet();
        stepOf[market] = step;
        mmOf[market] = mmBps;
        emit StepSet(market, step, mmBps);
    }

    /// Set once: where the funding indexes a liquidation snapshots come from.
    function setFundingSource(IFundingSource source) external {
        if (msg.sender != owner) revert NotOwner();
        if (address(fundingSource) != address(0)) revert AlreadySet();
        if (address(source) == address(0)) revert ZeroAddress();
        fundingSource = source;
        emit FundingSourceSet(address(source));
    }

    /// The liquidation of (`market`, `long`, `bucket`) generation `gen`: its price (0 = not liquidated) and funding.
    function liquidation(uint32 market, bool long, uint128 bucket, uint32 gen) external view returns (Liquidation memory) {
        return _liquidations[market][long][bucket][gen];
    }

    /// @notice Liquidate bucket (`market`, `long`, `bucket`): every position of its current generation is closed at the
    /// reference now, recorded with the funding indexes. Permissionless, once the reference has reached the bucket's
    /// edge. A long bucket 0 never is (fully covered).
    function liquidate(uint32 market, bool long, uint128 bucket) external {
        uint128 step = stepOf[market];
        if (step == 0) revert BadMarket();
        (uint256 px, bool ok) = ref.price(market);
        if (!ok) revert NoPrice();
        uint256 edge = uint256(bucket) * step;
        if (long ? (bucket == 0 || px > edge) : px < edge) revert NotCrossed();
        uint32 dead = generation[market][long][bucket]++;
        uint128[2] memory p;
        if (address(fundingSource) != address(0)) p = fundingSource.paid(market);
        _liquidations[market][long][bucket][dead] = Liquidation(uint64(px), p[0], p[1]);
        emit Liquidated(market, long, bucket, dead, px);
    }
}

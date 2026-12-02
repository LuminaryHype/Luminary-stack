// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IProofVerifier, IScreeningGate} from "../Interfaces.sol";
import {MarketRegistry} from "./MarketRegistry.sol";
import {PoolV2} from "./PoolV2.sol";
import {RefReader} from "./RefReader.sol";
import {TicketBook} from "./TicketBook.sol";
import {TicketDesk} from "./TicketDesk.sol";

/// @title PositionDesk (Luminary V2, HyperEVM)
/// @notice What a leveraged position does between calls. It verifies its proofs and acts in the pool through
/// TicketDesk's position hook (set once there); it holds and moves no tokens.
///   claim        — TicketClaimProof: the owner of a position in a liquidated bucket generation takes its value at that
///                  liquidation (price and funding as TicketBook recorded them) as a margin note. The payout and the
///                  position's margin are proven, and settle like a call's cash (buffer or surplus).
///   adjustMargin — TicketMarginProof: add margin from a note, or take some out within leverage at the reference. The
///                  old bucket generation must be alive and the new one current; the proof's price must be within 0.1%
///                  of RefReader's. No cash moves.
/// Both are exits and never pause.
contract PositionDesk {
    struct Claim {
        bytes32 root;
        bytes32 nullifier;
        bytes32 payoutNote;
        bool side;
        uint128 bucket;
        uint32 gen;
        uint256 payout; // quote micro-units, proven
        uint256 released; // the position's margin, proven
    }

    struct Margin {
        bytes32 root;
        bytes32 nullifier;
        bytes32 marginNullifier; // add only
        bytes32 newPosition;
        bytes32 marginOut;
        bool add;
        bool side;
        uint128 oldBucket;
        uint32 oldGen;
        uint128 newBucket;
        uint32 newGen;
        uint64 refPx; // the price the proof used
        bytes32 aspRoot;
    }

    uint256 public constant PX_TOLERANCE_BPS = 10;
    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    TicketDesk public immutable tickets;
    PoolV2 public immutable pool;
    MarketRegistry public immutable registry;
    RefReader public immutable ref;
    TicketBook public immutable book;
    IProofVerifier public immutable claimVerifier;
    IProofVerifier public immutable marginVerifier;

    event Claimed(uint32 indexed market, bool side, uint128 indexed bucket, uint32 gen, uint256 payout);
    event MarginAdjusted(uint32 indexed market, bool side, uint128 oldBucket, uint128 newBucket, bool add);

    error ZeroAddress();
    error NotLiquidated();
    error BadGeneration();
    error UnknownRoot();
    error BadPrice();
    error UnknownAssociationRoot();
    error InvalidProof();
    error NotInField();

    constructor(TicketDesk tickets_, IProofVerifier claim_, IProofVerifier margin_) {
        if (address(tickets_) == address(0) || address(claim_) == address(0) || address(margin_) == address(0)) revert ZeroAddress();
        tickets = tickets_;
        pool = tickets_.pool();
        registry = tickets_.registry();
        ref = tickets_.ref();
        book = tickets_.book();
        claimVerifier = claim_;
        marginVerifier = margin_;
    }

    function claim(uint32 market, Claim calldata k, bytes calldata proof) external {
        TicketBook.Liquidation memory l = book.liquidation(market, k.side, k.bucket, k.gen);
        if (l.px == 0) revert NotLiquidated();
        if (!pool.knownRoot(k.root)) revert UnknownRoot();
        bytes32[] memory inputs = new bytes32[](14);
        inputs[0] = k.root;
        inputs[1] = k.nullifier;
        inputs[2] = k.payoutNote;
        _market(inputs, 3, market);
        inputs[6] = _b(k.side);
        inputs[7] = bytes32(uint256(k.bucket));
        inputs[8] = bytes32(uint256(k.gen));
        inputs[9] = bytes32(uint256(l.px));
        inputs[10] = bytes32(uint256(l.paidLong));
        inputs[11] = bytes32(uint256(l.paidShort));
        inputs[12] = bytes32(k.payout);
        inputs[13] = bytes32(k.released);
        _verify(claimVerifier, proof, inputs);

        bytes32[] memory spend = new bytes32[](1);
        bytes32[] memory queue = new bytes32[](1);
        spend[0] = k.nullifier;
        queue[0] = k.payoutNote;
        tickets.positionHook(spend, queue, market, k.payout, k.released);
        emit Claimed(market, k.side, k.bucket, k.gen, k.payout);
    }

    function adjustMargin(uint32 market, Margin calldata g, bytes calldata proof) external {
        if (book.generation(market, g.side, g.oldBucket) != g.oldGen || book.generation(market, g.side, g.newBucket) != g.newGen) revert BadGeneration();
        if (!pool.knownRoot(g.root)) revert UnknownRoot();
        (uint256 px, bool ok) = ref.price(market);
        uint256 gap = px > g.refPx ? px - g.refPx : g.refPx - px;
        if (!ok || gap * 10_000 > px * PX_TOLERANCE_BPS) revert BadPrice();
        if (g.aspRoot != 0) {
            IScreeningGate gate = pool.gate();
            if (address(gate) == address(0) || !gate.isAssociationRoot(g.aspRoot)) revert UnknownAssociationRoot();
        }
        _verify(marginVerifier, proof, _marginInputs(market, g));

        bytes32[] memory spend = new bytes32[](g.add ? 2 : 1);
        bytes32[] memory queue = new bytes32[](2);
        spend[0] = g.nullifier;
        if (g.add) spend[1] = g.marginNullifier;
        queue[0] = g.newPosition;
        queue[1] = g.marginOut;
        tickets.positionHook(spend, queue, market, 0, 0);
        emit MarginAdjusted(market, g.side, g.oldBucket, g.newBucket, g.add);
    }

    function _marginInputs(uint32 market, Margin calldata g) private view returns (bytes32[] memory inputs) {
        inputs = new bytes32[](21);
        inputs[0] = g.root;
        inputs[1] = g.nullifier;
        inputs[2] = g.add ? g.marginNullifier : bytes32(0);
        inputs[3] = g.newPosition;
        inputs[4] = g.marginOut;
        _market(inputs, 5, market);
        inputs[8] = _b(g.add);
        inputs[9] = _b(g.side);
        inputs[10] = bytes32(uint256(g.oldBucket));
        inputs[11] = bytes32(uint256(g.oldGen));
        inputs[12] = bytes32(uint256(g.newBucket));
        inputs[13] = bytes32(uint256(g.newGen));
        inputs[14] = bytes32(uint256(g.refPx));
        inputs[15] = bytes32(uint256(book.stepOf(market)));
        inputs[16] = bytes32(uint256(book.mmOf(market)));
        inputs[17] = bytes32(uint256(registry.market(market).maxLeverageX10));
        uint128[2] memory indexes = tickets.paid(market);
        inputs[18] = bytes32(uint256(indexes[0]));
        inputs[19] = bytes32(uint256(indexes[1]));
        inputs[20] = g.aspRoot;
    }

    /// market, quote token, quote unit at inputs[at..at+2].
    function _market(bytes32[] memory inputs, uint256 at, uint32 market) private view {
        address quote = registry.market(market).quote;
        (, uint88 unit,) = pool.quotes(quote);
        inputs[at] = bytes32(uint256(market));
        inputs[at + 1] = bytes32(uint256(uint160(quote)));
        inputs[at + 2] = bytes32(uint256(unit));
    }

    function _verify(IProofVerifier verifier, bytes calldata proof, bytes32[] memory inputs) private {
        for (uint256 i; i < inputs.length; i++) {
            if (uint256(inputs[i]) >= FIELD) revert NotInField();
        }
        if (!verifier.verify(proof, inputs)) revert InvalidProof();
    }

    function _b(bool v) private pure returns (bytes32) {
        return bytes32(uint256(v ? 1 : 0));
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IProofVerifier, IScreeningGate} from "../Interfaces.sol";
import {HyperCore} from "./HyperCore.sol";
import {MarketRegistry} from "./MarketRegistry.sol";
import {PoolV2} from "./PoolV2.sol";

/// @title OutcomeDesk (Luminary V2, HyperEVM)
/// @notice Sealed calls on HIP-4 binary outcome markets: a pool module (PoolV2.isModule) and the HyperCore account that
/// holds the outcome shares behind every Outcome note, one for one. Fully collateralised:
///   placeOrder — OutcomeOrderProof: buy either side from a margin note, or sell an Outcome note's shares (side and
///                direction stay private).
///   pin        — at the call time; voids a halted market, too few orders, or a market whose resolution is under way.
///   settle     — OutcomeCrossProof per shard: every order is an order on YES, the call clears at one YES price (NO at
///                1 − p), and what buyers paid less what sellers received is exactly the complete sets the call creates.
///                The desk splits them on HyperCore from that quote (action 17), or merges and pays the sellers.
///   resolve    — HyperCore settles a market by itself (a YES share becomes settleFraction quote, NO the rest). The keeper
///                proposes the fraction; after RESOLVE_DELAY, if the owner or guardian did not veto it, anyone finalizes:
///                what a share of each side pays (less HyperCore's settlement fee) is fixed and the whole liability moves
///                into the pool; OutcomeClaimProof then turns each Outcome note into a margin note.
/// Every quote is USDC. Split and merge happen on HyperCore, against the desk's HyperCore balances: a split spends the
/// desk's HyperCore USDC (its float), so settle splits only when the float covers the sets, and sends the buyers' quote
/// from the pool to HyperCore in the same transaction to refill it; a merge needs the desk to hold both sides' shares
/// there (it reads them first), and its USDC (less HyperCore's fee) lands on HyperCore, which the keeper moves back to
/// this desk's HyperEVM buffer (toEvm), as it does the payout of a settled market before finalizing it. Confirmed on
/// mainnet (scripts/hip4-probe.ts, 6-7 Dec 2026): a share is 100,000 wei both in action 17 and in the spot balance
/// precompile, YES and NO sit at spot tokens 100,000,000 + 10 · outcome + side, a merge and a settled share keep 0.14%.
/// `coreHeld` lets anyone compare the desk's HyperCore shares with the notes outstanding.
contract OutcomeDesk {
    struct Verifiers {
        IProofVerifier order;
        IProofVerifier cross;
        IProofVerifier reclaim;
        IProofVerifier claim;
    }

    struct Placement {
        bytes32 root;
        bytes32 nullifier;
        bytes32 change;
        bytes32 commitment;
        bytes32 aspRoot;
    }

    struct Shard {
        bytes32[64] fills;
        bytes32[64] residuals;
        bytes32 stateOut;
    }

    struct Clearing {
        uint256 pStar; // micro-USD per YES share
        uint256 crossedQty; // shares
        bytes32 feeNote;
        uint256[6] totals; // yes bought, yes sold, no bought, no sold (shares), paid, received (quote micro-units)
    }

    struct Call {
        uint32 market;
        uint64 callTime;
        uint64 pinnedAt;
        uint16 feeBps;
        uint16 live;
        bool settled;
        bool voided;
    }

    /// A HIP-4 outcome behind a registry market.
    struct Outcome {
        uint32 outcome; // HyperCore outcome id
        uint64 shareWei; // action 17 wei per share
        uint16 settleFeeBps; // HyperCore's fee on a settled share's value
        uint64[2] coreToken; // spot-balance token index of YES and NO (0 = not confirmed yet)
        bool set;
    }

    struct Resolution {
        uint64 proposedAt;
        uint32 fraction; // micro-USD a YES share settles to (0..1e6)
        bool resolved;
        uint128[2] pay; // quote micro-units one YES and one NO share pay, fee taken off
    }

    uint256 public constant SHARD = 64;
    uint256 public constant MAX_ORDERS = 256;
    uint256 public constant SETTLE_DEADLINE = 2 hours;
    uint256 public constant RESOLVE_DELAY = 3 days; // longer than the owner timelock's 48 hours, so a veto can land
    uint16 public constant MAX_FEE_BPS = 100;
    uint16 public constant MAX_SETTLE_FEE_BPS = 500;
    uint256 internal constant ONE = 1e6;
    uint64 public constant CORE_USDC = 0; // USDC's HyperCore token index
    uint64 internal constant CORE_WEI_PER_UNIT = 100; // HyperCore USDC has 8 decimals, the quote 6
    uint256 internal constant BPS = 10_000;
    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    PoolV2 public immutable pool;
    MarketRegistry public immutable registry;
    IProofVerifier public immutable orderVerifier;
    IProofVerifier public immutable crossVerifier;
    IProofVerifier public immutable reclaimVerifier;
    IProofVerifier public immutable claimVerifier;
    address public immutable usdc; // every outcome market's quote, linked to HyperCore's USDC (CORE_USDC)

    address public owner;
    address public pendingOwner;
    address public guardian;
    address public keeper;
    mapping(address account => bool) public scheduler;
    uint16 public feeBps;
    uint128[2] public minAmount = [uint128(10e6), uint128(1)]; // a buy's quote micro-units, a sell's shares
    mapping(uint32 market => Outcome) internal _outcomes;
    mapping(uint32 market => Resolution) internal _resolutions;
    mapping(uint32 market => uint256[2]) public outstanding; // YES and NO shares behind Outcome notes
    mapping(uint32 market => uint256) public openCalls; // scheduled, neither settled nor voided

    Call[] internal _calls;
    mapping(uint256 id => bytes32[]) internal _slots;
    mapping(uint256 id => uint256[]) internal _free;

    event OutcomeSet(uint32 indexed market, uint32 outcome, uint64 shareWei, uint16 settleFeeBps);
    event CoreTokensSet(uint32 indexed market, uint64 yesToken, uint64 noToken);
    event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime);
    event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder);
    event CallPinned(uint256 indexed id);
    event CallSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, int256 sets, uint256[6] totals, bytes notes);
    event CallVoided(uint256 indexed id);
    event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled);
    event ResolutionProposed(uint32 indexed market, uint256 fraction);
    event ResolutionVetoed(uint32 indexed market);
    event Resolved(uint32 indexed market, uint256 fraction, uint256 payYes, uint256 payNo, uint256 liability);
    event Claimed(uint32 indexed market, bytes32 nullifier, bytes32 payout);
    event SchedulerSet(address indexed account, bool allowed);
    event RolesSet(address guardian, address keeper);
    event FeeSet(uint16 feeBps);
    event MovedToCore(uint256 amount);
    event MovedToEvm(uint256 amount);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error NotScheduler();
    error NotKeeper();
    error NotGuardian();
    error ZeroAddress();
    error BadCall();
    error BadMarket();
    error MarketNotListed();
    error NotCollecting();
    error NotPinned();
    error FloatShort(); // the desk's HyperCore USDC does not cover a split: the keeper tops it up (toCore), then settles
    error SharesShort(); // the desk does not hold both sides' shares a merge needs on HyperCore
    error AlreadySettled();
    error Voided();
    error TooEarly();
    error CallFull();
    error UnknownRoot();
    error BadCount();
    error BadFee();
    error BadTotals();
    error BufferShort();
    error Resolving();
    error NotResolved();
    error CallsOpen();
    error AlreadySet();
    error UnknownAssociationRoot();
    error AssociationRequired();
    error InvalidProof();
    error NotInField();
    error TransferFailed();

    constructor(address owner_, PoolV2 pool_, address usdc_, Verifiers memory v) {
        if (
            owner_ == address(0) || address(pool_) == address(0) || usdc_ == address(0) || address(v.order) == address(0)
                || address(v.cross) == address(0) || address(v.reclaim) == address(0) || address(v.claim) == address(0)
        ) revert ZeroAddress();
        usdc = usdc_;
        owner = owner_;
        pool = pool_;
        registry = pool_.registry();
        orderVerifier = v.order;
        crossVerifier = v.cross;
        reclaimVerifier = v.reclaim;
        claimVerifier = v.claim;
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    // --- calls ---------------------------------------------------------------

    function schedule(uint32 market, uint64 callTime) external returns (uint256 id) {
        if (!scheduler[msg.sender]) revert NotScheduler();
        MarketRegistry.Market memory m = registry.market(market);
        if (!m.listed) revert MarketNotListed();
        (, uint88 unit,) = pool.quotes(m.quote);
        Outcome storage o = _outcomes[market];
        if (m.kind != MarketRegistry.Kind.Outcome || !o.set || o.coreToken[0] == 0 || unit == 0 || callTime <= block.timestamp) revert BadCall();
        if (_resolutions[market].proposedAt != 0 || _resolutions[market].resolved) revert Resolving();
        id = _calls.length;
        Call storage c = _calls.push();
        c.market = market;
        c.callTime = callTime;
        c.feeBps = feeBps;
        openCalls[market]++;
        emit CallScheduled(id, market, callTime);
    }

    function placeOrder(uint256 id, Placement calldata p, bytes calldata proof, bytes calldata sealedOrder) external {
        Call storage c = _call(id);
        if (block.timestamp >= c.callTime || c.voided) revert NotCollecting();
        if (!registry.isListed(c.market)) revert MarketNotListed();
        if (_resolutions[c.market].proposedAt != 0 || _resolutions[c.market].resolved) revert Resolving();
        _checkAssociation(p.aspRoot);
        if (!pool.knownRoot(p.root)) revert UnknownRoot();
        if (p.commitment == 0) revert BadCount();
        bytes32[] memory inputs = new bytes32[](10);
        inputs[0] = p.root;
        inputs[1] = p.nullifier;
        inputs[2] = p.change;
        inputs[3] = p.commitment;
        _market(inputs, 4, c.market);
        inputs[7] = p.aspRoot;
        inputs[8] = bytes32(uint256(minAmount[0]));
        inputs[9] = bytes32(uint256(minAmount[1]));
        _verify(orderVerifier, proof, inputs);
        pool.spendFor(p.nullifier);
        pool.queueFor(p.change);
        uint256 slot = _rest(id, c, p.commitment);
        emit OrderResting(id, slot, p.commitment, sealedOrder);
    }

    function pin(uint256 id) external {
        Call storage c = _call(id);
        if (block.timestamp < c.callTime) revert TooEarly();
        if (c.pinnedAt != 0 || c.voided) revert Voided();
        c.pinnedAt = uint64(block.timestamp);
        MarketRegistry.Market memory m = registry.market(c.market);
        Resolution storage r = _resolutions[c.market];
        if (!m.listed || c.live < (m.minParticipants == 0 ? 1 : m.minParticipants) || r.proposedAt != 0 || r.resolved) return _void(id, c);
        emit CallPinned(id);
    }

    /// @notice Settle pinned call `id`: one OutcomeCrossProof per shard, in order. The last shard proves `k.totals`;
    /// the complete sets they imply are split or merged on HyperCore in the same transaction.
    function settle(uint256 id, Clearing calldata k, Shard[] calldata shards, bytes[] calldata proofs, bytes calldata notes) external {
        Call storage c = _call(id);
        if (c.pinnedAt == 0) revert NotPinned();
        if (c.settled) revert AlreadySettled();
        if (c.voided) revert Voided();
        _verifyShards(id, c, k, shards, proofs);
        c.settled = true;
        c.live = 0;
        openCalls[c.market]--;
        _applyOutputs(id, shards, k.feeNote);
        int256 sets = _settleSets(c.market, k.totals);
        emit CallSettled(id, k.pStar, k.crossedQty, sets, k.totals, notes);
    }

    function _verifyShards(uint256 id, Call storage c, Clearing calldata k, Shard[] calldata shards, bytes[] calldata proofs) private {
        uint256 n = _slots[id].length;
        uint256 count = n == 0 ? 1 : (n + SHARD - 1) / SHARD;
        if (shards.length != count || proofs.length != count) revert BadCount();
        bytes32 state;
        for (uint256 s; s < count; s++) {
            _verify(crossVerifier, proofs[s], _shardInputs(id, c, k, shards[s], s, s + 1 == count, state));
            state = shards[s].stateOut;
        }
    }

    function _shardInputs(uint256 id, Call storage c, Clearing calldata k, Shard calldata s, uint256 index, bool last, bytes32 stateIn)
        private
        view
        returns (bytes32[] memory inputs)
    {
        inputs = new bytes32[](17 + 3 * SHARD);
        _market(inputs, 0, c.market);
        inputs[3] = bytes32(uint256(c.feeBps));
        inputs[4] = bytes32(k.pStar);
        inputs[5] = bytes32(k.crossedQty);
        bytes32[] storage list = _slots[id];
        for (uint256 j; j < SHARD; j++) {
            uint256 slot = index * SHARD + j;
            if (slot < list.length) inputs[6 + j] = list[slot];
            inputs[6 + SHARD + j] = s.fills[j];
            inputs[6 + 2 * SHARD + j] = s.residuals[j];
        }
        uint256 t = 6 + 3 * SHARD;
        inputs[t] = pool.feeOwner();
        inputs[t + 1] = last ? k.feeNote : bytes32(0);
        inputs[t + 2] = stateIn;
        inputs[t + 3] = s.stateOut;
        inputs[t + 4] = bytes32(uint256(last ? 1 : 0));
        for (uint256 j; j < 6; j++) {
            inputs[t + 5 + j] = last ? bytes32(k.totals[j]) : bytes32(0);
        }
    }

    function _applyOutputs(uint256 id, Shard[] calldata shards, bytes32 feeNote) private {
        uint256 n = _slots[id].length;
        for (uint256 i; i < n; i++) {
            Shard calldata s = shards[i / SHARD];
            if (s.fills[i % SHARD] != 0) pool.queueFor(s.fills[i % SHARD]);
            if (s.residuals[i % SHARD] != 0) pool.queueFor(s.residuals[i % SHARD]);
        }
        if (feeNote != 0) pool.queueFor(feeNote);
    }

    /// The call's complete sets: paid − received = sets · 1 quote token (the proof checked it). Sets created: their quote
    /// leaves the pool for this desk and HyperCore splits them. Sets merged: HyperCore merges them and this desk's buffer
    /// pays the sellers' quote into the pool.
    function _settleSets(uint32 market, uint256[6] calldata t) private returns (int256 sets) {
        uint256[2] storage held = outstanding[market];
        held[0] = held[0] + t[0] - t[1];
        held[1] = held[1] + t[2] - t[3];
        (address quote, uint256 unit) = _quote(market);
        Outcome storage o = _outcomes[market];
        if (t[4] >= t[5]) {
            uint256 made = (t[4] - t[5]) / ONE;
            if (made != 0) {
                // the float as of this block's start must cover the split by itself; the quote bridged here refills it
                if (HyperCore.spotBalance(address(this), CORE_USDC) < made * ONE * CORE_WEI_PER_UNIT) revert FloatShort();
                uint256 amount = (t[4] - t[5]) * unit;
                pool.moduleWithdraw(quote, address(this), amount);
                HyperCore.bridgeIn(quote, CORE_USDC, amount);
                HyperCore.outcomeOp(HyperCore.SPLIT_OUTCOME, o.outcome, uint64(made * o.shareWei));
            }
            sets = int256(made);
        } else {
            uint256 merged = (t[5] - t[4]) / ONE;
            uint64 need = uint64(merged * o.shareWei);
            if (HyperCore.spotBalance(address(this), o.coreToken[0]) < need || HyperCore.spotBalance(address(this), o.coreToken[1]) < need) revert SharesShort();
            HyperCore.outcomeOp(HyperCore.MERGE_OUTCOME, o.outcome, uint64(merged * o.shareWei));
            uint256 owed = (t[5] - t[4]) * unit;
            if (_balance(quote) < owed) revert BufferShort();
            _transfer(quote, address(pool), owed);
            sets = -int256(merged);
        }
    }

    function abandon(uint256 id) external {
        Call storage c = _call(id);
        if (c.pinnedAt == 0 || block.timestamp < c.pinnedAt + SETTLE_DEADLINE) revert TooEarly();
        if (c.settled) revert AlreadySettled();
        if (c.voided) revert Voided();
        _void(id, c);
    }

    /// @notice OutcomeReclaimProof: cancel before the call time, or take an order back from a voided call.
    function reclaim(uint256 id, uint256 slot, bytes32 orderNullifier, bytes32 refund, bytes calldata proof) external {
        Call storage c = _call(id);
        bool cancel = c.pinnedAt == 0 && !c.voided && block.timestamp < c.callTime;
        if (!cancel && !c.voided) revert NotCollecting();
        bytes32 commitment = _slots[id][slot];
        if (commitment == 0) revert BadCount();
        bytes32[] memory inputs = new bytes32[](6);
        _market(inputs, 0, c.market);
        inputs[3] = commitment;
        inputs[4] = orderNullifier;
        inputs[5] = refund;
        _verify(reclaimVerifier, proof, inputs);
        pool.spendFor(orderNullifier);
        if (cancel) {
            _slots[id][slot] = 0;
            _free[id].push(slot);
            c.live--;
        }
        pool.queueFor(refund);
        emit OrderReclaimed(id, slot, commitment, cancel);
    }

    // --- resolution ----------------------------------------------------------

    /// @notice Keeper: HyperCore settled `market` with a YES share worth `fraction` micro-USD. Stops new calls at once.
    function proposeResolution(uint32 market, uint32 fraction) external {
        if (msg.sender != keeper) revert NotKeeper();
        Resolution storage r = _resolutions[market];
        if (!_outcomes[market].set || r.resolved || fraction > ONE) revert BadMarket();
        r.proposedAt = uint64(block.timestamp);
        r.fraction = fraction;
        emit ResolutionProposed(market, fraction);
    }

    /// @notice Owner or guardian: reject a proposed resolution (a wrong fraction); the keeper proposes again.
    function vetoResolution(uint32 market) external {
        if (msg.sender != owner && msg.sender != guardian) revert NotGuardian();
        Resolution storage r = _resolutions[market];
        if (r.resolved || r.proposedAt == 0) revert BadMarket();
        r.proposedAt = 0;
        emit ResolutionVetoed(market);
    }

    /// @notice Anyone, RESOLVE_DELAY after an unvetoed proposal, once no call of the market is open: fixes what a share
    /// of each side pays and moves the whole liability from this desk's buffer into the pool.
    function finalizeResolution(uint32 market) external {
        Resolution storage r = _resolutions[market];
        if (r.resolved || r.proposedAt == 0 || block.timestamp < r.proposedAt + RESOLVE_DELAY) revert TooEarly();
        if (openCalls[market] != 0) revert CallsOpen();
        uint256 keep = BPS - _outcomes[market].settleFeeBps;
        uint256 payYes = (uint256(r.fraction) * keep) / BPS;
        uint256 payNo = ((ONE - r.fraction) * keep) / BPS;
        uint256[2] storage held = outstanding[market];
        uint256 liability = held[0] * payYes + held[1] * payNo;
        r.pay = [uint128(payYes), uint128(payNo)];
        r.resolved = true;
        (address quote, uint256 unit) = _quote(market);
        if (liability != 0) {
            if (_balance(quote) < liability * unit) revert BufferShort();
            _transfer(quote, address(pool), liability * unit);
        }
        emit Resolved(market, r.fraction, payYes, payNo, liability);
    }

    /// @notice OutcomeClaimProof: an Outcome note of a resolved market becomes a margin note of what its shares pay.
    function claim(uint32 market, bytes32 root, bytes32 nullifier, bytes32 payout, bytes calldata proof) external {
        Resolution storage r = _resolutions[market];
        if (!r.resolved) revert NotResolved();
        if (!pool.knownRoot(root)) revert UnknownRoot();
        bytes32[] memory inputs = new bytes32[](8);
        inputs[0] = root;
        inputs[1] = nullifier;
        inputs[2] = payout;
        _market(inputs, 3, market);
        inputs[6] = bytes32(uint256(r.pay[0]));
        inputs[7] = bytes32(uint256(r.pay[1]));
        _verify(claimVerifier, proof, inputs);
        pool.spendFor(nullifier);
        pool.queueFor(payout);
        emit Claimed(market, nullifier, payout);
    }

    // --- views ---------------------------------------------------------------

    function calls(uint256 id) external view returns (Call memory) {
        return _calls[id];
    }

    function orderList(uint256 id) external view returns (bytes32[] memory) {
        return _slots[id];
    }

    function outcomes(uint32 market) external view returns (Outcome memory) {
        return _outcomes[market];
    }

    function resolutions(uint32 market) external view returns (Resolution memory) {
        return _resolutions[market];
    }

    /// The desk's YES and NO shares on HyperCore (raw spot balances), once the token indices are set: anyone can compare
    /// them with `outstanding`.
    function coreHeld(uint32 market) external view returns (uint64 yes, uint64 no) {
        Outcome storage o = _outcomes[market];
        if (o.coreToken[0] == 0 && o.coreToken[1] == 0) revert BadMarket();
        return (HyperCore.spotBalance(address(this), o.coreToken[0]), HyperCore.spotBalance(address(this), o.coreToken[1]));
    }

    // --- keeper: the HyperCore float ----------------------------------------

    /// @notice Keeper: send `amount` (6-decimal) of this desk's HyperEVM USDC to its HyperCore spot balance (the float
    /// splits spend). It lands a block later.
    function toCore(uint256 amount) external {
        if (msg.sender != keeper) revert NotKeeper();
        HyperCore.bridgeIn(usdc, CORE_USDC, amount);
        emit MovedToCore(amount);
    }

    /// @notice Keeper: move `amount` (6-decimal) of this desk's HyperCore USDC back to its HyperEVM buffer: merges and
    /// settled markets pay out there, sellers and claims are paid here. It lands a block later.
    function toEvm(uint256 amount) external {
        if (msg.sender != keeper) revert NotKeeper();
        HyperCore.sendAsset(HyperCore.systemAddress(CORE_USDC), CORE_USDC, uint64(amount * CORE_WEI_PER_UNIT));
        emit MovedToEvm(amount);
    }

    // --- owner ---------------------------------------------------------------

    /// The HIP-4 outcome behind an Outcome market, set once.
    function setOutcome(uint32 market, uint32 outcome, uint64 shareWei, uint16 settleFeeBps) external onlyOwner {
        MarketRegistry.Market memory m = registry.market(market);
        if (m.kind != MarketRegistry.Kind.Outcome || m.quote != usdc || shareWei == 0 || settleFeeBps > MAX_SETTLE_FEE_BPS) revert BadMarket();
        Outcome storage o = _outcomes[market];
        if (o.set) revert AlreadySet();
        o.outcome = outcome;
        o.shareWei = shareWei;
        o.settleFeeBps = settleFeeBps;
        o.set = true;
        emit OutcomeSet(market, outcome, shareWei, settleFeeBps);
    }

    function setCoreTokens(uint32 market, uint64 yesToken, uint64 noToken) external onlyOwner {
        if (!_outcomes[market].set) revert BadMarket();
        _outcomes[market].coreToken = [yesToken, noToken];
        emit CoreTokensSet(market, yesToken, noToken);
    }

    function setScheduler(address account, bool allowed_) external onlyOwner {
        scheduler[account] = allowed_;
        emit SchedulerSet(account, allowed_);
    }

    function setRoles(address guardian_, address keeper_) external onlyOwner {
        guardian = guardian_;
        keeper = keeper_;
        emit RolesSet(guardian_, keeper_);
    }

    function setFee(uint16 feeBps_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert BadFee();
        feeBps = feeBps_;
        emit FeeSet(feeBps_);
    }

    function setMinAmount(uint128 buyQuote, uint128 sellShares) external onlyOwner {
        if (buyQuote == 0 || sellShares == 0) revert BadCount();
        minAmount = [buyQuote, sellShares];
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // --- internals -----------------------------------------------------------

    function _call(uint256 id) private view returns (Call storage c) {
        if (id >= _calls.length) revert BadCall();
        c = _calls[id];
    }

    function _checkAssociation(bytes32 aspRoot) private view {
        IScreeningGate gate = pool.gate();
        if (aspRoot != 0) {
            if (address(gate) == address(0) || !gate.isAssociationRoot(aspRoot)) revert UnknownAssociationRoot();
        } else if (address(gate) != address(0) && gate.associationRequired()) {
            revert AssociationRequired();
        }
    }

    function _quote(uint32 market) private view returns (address quote, uint256 unit) {
        quote = registry.market(market).quote;
        (, uint88 u,) = pool.quotes(quote);
        unit = u;
    }

    function _market(bytes32[] memory inputs, uint256 at, uint32 market) private view {
        (address quote, uint256 unit) = _quote(market);
        inputs[at] = bytes32(uint256(market));
        inputs[at + 1] = bytes32(uint256(uint160(quote)));
        inputs[at + 2] = bytes32(unit);
    }

    function _rest(uint256 id, Call storage c, bytes32 commitment) private returns (uint256 slot) {
        if (c.live >= MAX_ORDERS) revert CallFull();
        bytes32[] storage list = _slots[id];
        uint256[] storage free = _free[id];
        if (free.length != 0) {
            slot = free[free.length - 1];
            free.pop();
            list[slot] = commitment;
        } else {
            slot = list.length;
            list.push(commitment);
        }
        c.live++;
    }

    function _void(uint256 id, Call storage c) private {
        c.voided = true;
        openCalls[c.market]--;
        emit CallVoided(id);
    }

    function _verify(IProofVerifier verifier, bytes calldata proof, bytes32[] memory inputs) private {
        for (uint256 i; i < inputs.length; i++) {
            if (uint256(inputs[i]) >= FIELD) revert NotInField();
        }
        if (!verifier.verify(proof, inputs)) revert InvalidProof();
    }

    function _balance(address token) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }

    function _transfer(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || token.code.length == 0 || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
    }
}

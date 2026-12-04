// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IProofVerifier, IScreeningGate} from "../Interfaces.sol";
import {CoreDesk} from "./CoreDesk.sol";
import {HyperCore} from "./HyperCore.sol";
import {MarketRegistry} from "./MarketRegistry.sol";
import {PoolV2} from "./PoolV2.sol";
import {RefReader} from "./RefReader.sol";
import {TicketBook} from "./TicketBook.sol";

/// @title TicketDesk (Luminary V2, HyperEVM)
/// @notice Leveraged calls, Capped Tickets and margin perps (their maintenance margin comes from TicketBook): the pool's
/// module (PoolV2.module). Claims of liquidated positions and margin changes run in PositionDesk, which acts in the pool
/// through `positionHook` (set once). It verifies the ticket proofs and spends notes
/// and adds commitments in PoolV2; it never moves tokens.
///   schedule  — a scheduler opens a call of a listed Ticket market (with a TicketBook grid).
///   placeOrder — TicketOrderProof: an open order (margin locked; an entry, so the pool's pause stops it) or a close
///               order (a ticket; an exit, never paused). A close of a liquidated generation is refused.
///   pin       — at the call time, anyone pins RefReader's reference, or the call voids.
///   hedge     — the scheduler records the call's net (B − S, checked by the last shard) and sends it, in whole lots,
///               to CoreDesk as one IOC order at `limitPx`. Under a lot of net stays with the pool.
///   settle    — once CoreDesk's intent is confirmed or failed: TicketClearProof for every shard in one transaction, with
///               CoreDesk's fill and average price as public inputs, the liquidated closes marked dead, and every new
///               ticket's bucket generation checked current. Outputs apply only after all shards verify.
///   abandon / reclaim — as PoolV2's calls (TicketReclaimProof): a voided or abandoned call returns every order.
/// Cash: every settlement proves what it pays out and the margin it frees. When tickets won (payouts above the freed
/// margin) the difference is paid into the pool from this contract's own balance of the quote token, the settlement
/// buffer, which CoreDesk refills from the hedge's gains; the call waits until the buffer holds it. When they lost, the
/// pool holds that much more than its notes: it is recorded as surplus, and the scheduler can only send it to CoreDesk
/// (the hedge took the matching loss). So the pool's tokens always cover its notes.
/// Funding: the funding keeper accrues HyperCore's hourly rate into two indexes per market (what longs, what shorts
/// have paid), at most once an hour and at most HyperCore's 4% cap, priced at RefReader's reference.
contract TicketDesk {
    struct Verifiers {
        IProofVerifier order;
        IProofVerifier clear;
        IProofVerifier reclaim;
    }

    struct Placement {
        bytes32 root;
        bytes32 nullifier;
        bytes32 change; // 0 for a close
        bytes32 commitment;
        bool close;
        bool side; // close: the ticket's side
        uint128 bucket; // close
        uint32 gen; // close
        bytes32 aspRoot;
    }

    struct Shard {
        bytes32[64] fills;
        bytes32[64] residuals;
        uint256[64] newTags; // 1 + bucket + long · 2^128, 0 = no new ticket
        uint32[64] newGens;
        bytes32 stateOut;
    }

    struct Call {
        uint32 market;
        uint64 callTime;
        uint64 pinnedAt;
        uint64 refPx; // micro-USD
        uint16 live;
        bool settled;
        bool voided;
        bool hedged;
        bool netBuy;
        uint128 netAbs; // B − S in micro-units, as recorded by hedge
        uint256 intent; // CoreDesk intent id + 1; 0 = no intent
    }

    /// What a close order showed when placed: its bucket, to tell at settlement whether it was liquidated since.
    struct CloseInfo {
        bool close;
        bool side;
        uint128 bucket;
        uint32 gen;
    }

    uint256 public constant SHARD = 64;
    uint256 public constant MAX_ORDERS = 256;
    uint256 public constant SETTLE_DEADLINE = 2 hours;
    uint256 internal constant TWO_128 = 1 << 128;
    uint256 public constant MAX_RATE_PPM = 40_000; // 4% an hour: HyperCore's funding cap
    uint256 internal constant MAX_PAID = 1 << 64; // ticket_order bounds the indexes

    PoolV2 public immutable pool;
    MarketRegistry public immutable registry;
    RefReader public immutable ref;
    TicketBook public immutable book;
    CoreDesk public immutable desk;
    IProofVerifier public immutable orderVerifier;
    IProofVerifier public immutable clearVerifier;
    IProofVerifier public immutable reclaimVerifier;

    address public owner;
    address public pendingOwner;
    mapping(address account => bool) public scheduler;
    uint128 public minMargin = 1e6; // quote micro-units an order must lock
    mapping(uint32 market => uint128[2]) internal _paid; // funding indexes: what longs, what shorts have paid
    mapping(uint32 market => uint64) public lastAccrued;
    address public fundingKeeper;
    address public positions; // PositionDesk, set once
    mapping(address token => uint256) public surplus; // tokens the pool holds beyond its notes, owed to the hedge

    Call[] internal _calls;
    mapping(uint256 id => bytes32[]) internal _slots;
    mapping(uint256 id => uint256[]) internal _free;
    mapping(uint256 id => mapping(uint256 slot => CloseInfo)) internal _closes;

    event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime);
    event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bool close, bytes sealedOrder);
    event CallPinned(uint256 indexed id, uint256 refPx);
    event CallHedged(uint256 indexed id, int256 net, uint256 intent);
    event CallSettled(uint256 indexed id, uint256 refPx, uint256 netAbs, uint256 filledAbs, uint256 avgPx, uint256 payouts, uint256 released, bytes notes);
    event SurplusReleased(address indexed token, uint256 amount);
    event FundingAccrued(uint32 indexed market, int256 ratePpm, uint256 px, uint128 paidLong, uint128 paidShort);
    event FundingKeeperSet(address keeper);
    event CallVoided(uint256 indexed id);
    event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled);
    event SchedulerSet(address indexed account, bool allowed);
    event MinMarginSet(uint256 minMargin);
    event PositionsSet(address positions);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error NotScheduler();
    error ZeroAddress();
    error BadCall();
    error MarketNotListed();
    error NotCollecting();
    error NotPinned();
    error NotHedged();
    error AlreadyHedged();
    error AlreadySettled();
    error Voided();
    error TooEarly();
    error CallFull();
    error UnknownRoot();
    error NoteSpent();
    error Liquidated();
    error IsPaused();
    error BadCount();
    error BadGeneration();
    error IntentOpen();
    error UnknownAssociationRoot();
    error AssociationRequired();
    error InvalidProof();
    error NotInField();
    error NotFundingKeeper();
    error BadRate();
    error BufferShort();
    error OverSurplus();
    error TransferFailed();
    error NotPositions();

    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    constructor(address owner_, PoolV2 pool_, RefReader ref_, TicketBook book_, CoreDesk desk_, Verifiers memory v) {
        if (
            owner_ == address(0) || address(pool_) == address(0) || address(ref_) == address(0) || address(book_) == address(0)
                || address(desk_) == address(0) || address(v.order) == address(0) || address(v.clear) == address(0)
                || address(v.reclaim) == address(0)
        ) revert ZeroAddress();
        owner = owner_;
        pool = pool_;
        registry = pool_.registry();
        ref = ref_;
        book = book_;
        desk = desk_;
        orderVerifier = v.order;
        clearVerifier = v.clear;
        reclaimVerifier = v.reclaim;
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
        if (!_leveraged(m.kind) || book.stepOf(market) == 0 || callTime <= block.timestamp) revert BadCall();
        (, uint88 quoteUnit,) = pool.quotes(m.quote);
        if (quoteUnit == 0) revert BadCall();
        id = _calls.length;
        Call storage c = _calls.push();
        c.market = market;
        c.callTime = callTime;
        emit CallScheduled(id, market, callTime);
    }

    function placeOrder(uint256 id, Placement calldata p, bytes calldata proof, bytes calldata sealedOrder) external {
        Call storage c = _call(id);
        if (block.timestamp >= c.callTime || c.voided) revert NotCollecting();
        if (!p.close) {
            if (pool.entriesPaused()) revert IsPaused(); // a close is an exit: never paused
            if (!registry.isListed(c.market)) revert MarketNotListed();
        } else if (book.generation(c.market, p.side, p.bucket) != p.gen) {
            revert Liquidated();
        }
        _checkAssociation(p.aspRoot, !p.close);
        if (!pool.knownRoot(p.root)) revert UnknownRoot();
        if (p.commitment == 0) revert BadCount();

        bytes32[] memory inputs = new bytes32[](14);
        inputs[0] = p.root;
        inputs[1] = p.nullifier;
        inputs[2] = p.change;
        inputs[3] = p.commitment;
        _market(inputs, 4, c.market);
        inputs[7] = _b(p.close);
        inputs[8] = _b(p.side);
        inputs[9] = bytes32(uint256(p.bucket));
        inputs[10] = bytes32(uint256(p.gen));
        inputs[11] = p.aspRoot;
        inputs[12] = bytes32(uint256(minMargin));
        inputs[13] = placementContext(id, keccak256(sealedOrder)); // the sealed copies are bound: no replay with others
        _verify(orderVerifier, proof, inputs);

        pool.spendFor(p.nullifier);
        if (!p.close) pool.queueFor(p.change);
        uint256 slot = _rest(id, c, p.commitment);
        _closes[id][slot] = CloseInfo(p.close, p.side, p.bucket, p.gen);
        emit OrderResting(id, slot, p.commitment, p.close, sealedOrder);
    }

    /// The placement context a ticket_order proof binds: this chain, this desk, call `id` and the sealed copies' hash.
    function placementContext(uint256 id, bytes32 sealedHash) public view returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode(block.chainid, address(this), id, sealedHash))) % FIELD);
    }

    /// @notice At the call time, pin the reference (RefReader), or void the call: no price, too few orders, or halted.
    function pin(uint256 id) external {
        Call storage c = _call(id);
        if (block.timestamp < c.callTime) revert TooEarly();
        if (c.pinnedAt != 0 || c.voided) revert Voided();
        c.pinnedAt = uint64(block.timestamp);
        MarketRegistry.Market memory m = registry.market(c.market);
        (uint256 px, bool ok) = ref.pin(id, c.market);
        if (!ok || c.live < (m.minParticipants == 0 ? 1 : m.minParticipants) || !m.listed) return _void(id, c);
        c.refPx = uint64(px);
        emit CallPinned(id, px);
    }

    /// @notice Scheduler: record the call's net `net` (= B − S, which the last shard proves) and send it, in whole lots,
    /// to CoreDesk at `limitPx`. A net under one lot sends nothing.
    function hedge(uint256 id, int256 net, uint64 limitPx) external {
        if (!scheduler[msg.sender]) revert NotScheduler();
        Call storage c = _call(id);
        if (c.pinnedAt == 0 || c.voided || c.settled) revert NotPinned();
        if (c.hedged) revert AlreadyHedged();
        uint256 abs = net < 0 ? uint256(-net) : uint256(net);
        if (abs > type(uint128).max) revert BadCount();
        c.hedged = true;
        c.netBuy = net > 0;
        c.netAbs = uint128(abs);
        uint256 lot = HyperCore.lot(HyperCore.szDecimals(registry.market(c.market).coreIndex));
        uint256 sent = abs / lot * lot;
        if (sent != 0) c.intent = desk.openIntent(uint64(id), c.market, net > 0 ? int256(sent) : -int256(sent), limitPx) + 1;
        emit CallHedged(id, net, c.intent);
    }

    /// @notice Settle hedged call `id`: one TicketClearProof per 64-slot shard, in order, in one transaction.
    /// `payouts` and `released` are the call's cash totals (quote micro-units), proven by the last shard.
    function settle(uint256 id, Shard[] calldata shards, bytes[] calldata proofs, uint256 payouts, uint256 released, bytes calldata notes) external {
        Call storage c = _call(id);
        if (c.settled) revert AlreadySettled();
        if (c.voided) revert Voided();
        if (!c.hedged) revert NotHedged();
        Ctx memory x;
        x.payouts = payouts;
        x.released = released;
        _verifyShards(id, c, shards, proofs, x);
        c.settled = true;
        c.live = 0;
        _settleCash(c.market, payouts, released);
        uint256 n = _slots[id].length;
        for (uint256 i; i < n; i++) {
            Shard calldata s = shards[i / SHARD];
            if (s.fills[i % SHARD] != 0) pool.queueFor(s.fills[i % SHARD]);
            if (s.residuals[i % SHARD] != 0) pool.queueFor(s.residuals[i % SHARD]);
        }
        emit CallSettled(id, c.refPx, c.netAbs, x.filledAbs, x.avgPx, payouts, released, notes);
    }

    struct Ctx {
        uint256 filledAbs;
        uint256 avgPx;
        bytes32 stateIn; // 0 opens the first shard
        bool last;
        uint256 payouts;
        uint256 released;
    }

    /// Winners' payouts beyond the freed margin come from the buffer into the pool; losers' margin beyond the payouts
    /// becomes surplus.
    function _settleCash(uint32 market, uint256 payouts, uint256 released) private {
        address quote = registry.market(market).quote;
        (, uint88 unit,) = pool.quotes(quote);
        if (payouts > released) {
            uint256 need = (payouts - released) * unit;
            if (_balance(quote) < need) revert BufferShort();
            _transfer(quote, address(pool), need);
        } else if (released > payouts) {
            surplus[quote] += (released - payouts) * unit;
        }
    }

    /// @notice Scheduler: send `amount` of the pool's `token` surplus to CoreDesk, to cover the hedge's matching loss.
    function releaseSurplus(address token, uint256 amount) external {
        if (!scheduler[msg.sender]) revert NotScheduler();
        if (amount > surplus[token]) revert OverSurplus();
        surplus[token] -= amount;
        pool.moduleWithdraw(token, address(desk), amount);
        emit SurplusReleased(token, amount);
    }

    /// @notice Funding keeper: accrue an hour of funding at `ratePpm` (millionths an hour; > 0 longs pay shorts) on
    /// `market`, priced at the reference.
    function accrue(uint32 market, int256 ratePpm) external {
        if (msg.sender != fundingKeeper) revert NotFundingKeeper();
        if (block.timestamp < uint256(lastAccrued[market]) + 1 hours) revert TooEarly();
        uint256 abs = ratePpm < 0 ? uint256(-ratePpm) : uint256(ratePpm);
        if (abs > MAX_RATE_PPM || !_leveraged(registry.market(market).kind)) revert BadRate();
        (uint256 px, bool ok) = ref.price(market);
        if (!ok) revert BadRate();
        uint128[2] storage paidNow = _paid[market];
        uint256 side = ratePpm > 0 ? 0 : 1;
        uint256 next = paidNow[side] + abs * px / 1e6;
        if (next >= MAX_PAID) revert BadRate();
        paidNow[side] = uint128(next);
        lastAccrued[market] = uint64(block.timestamp);
        emit FundingAccrued(market, ratePpm, px, paidNow[0], paidNow[1]);
    }

    /// One proof per 64-slot shard, in order; each opens the state the previous one closed.
    function _verifyShards(uint256 id, Call storage c, Shard[] calldata shards, bytes[] calldata proofs, Ctx memory x) private {
        uint256 n = _slots[id].length;
        uint256 count = n == 0 ? 1 : (n + SHARD - 1) / SHARD;
        if (shards.length != count || proofs.length != count) revert BadCount();
        (x.filledAbs, x.avgPx) = _fill(c);
        for (uint256 k; k < count; k++) {
            x.last = k + 1 == count;
            _verify(clearVerifier, proofs[k], _shardInputs(id, c, shards[k], k, x));
            x.stateIn = shards[k].stateOut;
        }
    }

    /// CoreDesk's fill of the call's intent: (0, 0) without one; the intent must have ended.
    function _fill(Call storage c) private view returns (uint256 filledAbs, uint256 avgPx) {
        if (c.intent == 0) return (0, 0);
        CoreDesk.Intent memory t = desk.intents(c.intent - 1);
        if (t.status == CoreDesk.Status.Open) revert IntentOpen();
        if (t.status == CoreDesk.Status.Confirmed) {
            filledAbs = t.filled < 0 ? uint256(int256(-t.filled)) : uint256(int256(t.filled));
            avgPx = t.avgPx;
        }
    }

    /// ticket_clear_v2 public inputs of shard `k`, in circuit order: new tickets' generations must be current, and a
    /// close whose bucket was liquidated since it was placed is marked dead.
    function _shardInputs(uint256 id, Call storage c, Shard calldata s, uint256 k, Ctx memory x) private view returns (bytes32[] memory inputs) {
        inputs = new bytes32[](18 + 6 * SHARD);
        _market(inputs, 0, c.market);
        inputs[3] = bytes32(uint256(c.refPx));
        inputs[4] = bytes32(uint256(book.stepOf(c.market)));
        inputs[5] = bytes32(uint256(registry.market(c.market).maxLeverageX10));
        inputs[6] = bytes32(uint256(book.mmOf(c.market)));
        uint128[2] memory indexes = _paid[c.market];
        inputs[7] = bytes32(uint256(indexes[0]));
        inputs[8] = bytes32(uint256(indexes[1]));
        inputs[9] = _b(c.netBuy);
        inputs[10] = bytes32(uint256(c.netAbs));
        inputs[11] = bytes32(x.filledAbs);
        inputs[12] = bytes32(x.avgPx);
        for (uint256 j; j < SHARD; j++) {
            _slotInputs(inputs, id, c.market, s, k * SHARD + j, j);
        }
        inputs[13 + 6 * SHARD] = x.stateIn;
        inputs[14 + 6 * SHARD] = s.stateOut;
        inputs[15 + 6 * SHARD] = _b(x.last);
        inputs[16 + 6 * SHARD] = bytes32(x.last ? x.payouts : 0);
        inputs[17 + 6 * SHARD] = bytes32(x.last ? x.released : 0);
    }

    /// Slot `slot` (index `j` in its shard): its order, outputs, new ticket's bucket (whose generation must be current),
    /// and whether it is a close whose bucket was liquidated since it was placed.
    function _slotInputs(bytes32[] memory inputs, uint256 id, uint32 market, Shard calldata s, uint256 slot, uint256 j) private view {
        bytes32[] storage list = _slots[id];
        bytes32 commitment = slot < list.length ? list[slot] : bytes32(0);
        inputs[13 + j] = commitment;
        inputs[13 + SHARD + j] = s.fills[j];
        inputs[13 + 2 * SHARD + j] = s.residuals[j];
        inputs[13 + 3 * SHARD + j] = bytes32(s.newTags[j]);
        inputs[13 + 4 * SHARD + j] = bytes32(uint256(s.newGens[j]));
        if (s.newTags[j] != 0) {
            uint256 t = s.newTags[j] - 1;
            if (book.generation(market, t >= TWO_128, uint128(t)) != s.newGens[j]) revert BadGeneration();
        }
        CloseInfo memory ci = _closes[id][slot];
        inputs[13 + 5 * SHARD + j] = _b(commitment != 0 && ci.close && book.generation(market, ci.side, ci.bucket) != ci.gen);
    }

    /// @notice PositionDesk only (claims and margin changes it has verified): spend `spend`, add `queue`, and settle a
    /// claim's proven `payouts` against the margin it `released`.
    function positionHook(bytes32[] calldata spend, bytes32[] calldata queue, uint32 market, uint256 payouts, uint256 released) external {
        if (msg.sender != positions) revert NotPositions();
        for (uint256 i; i < spend.length; i++) {
            pool.spendFor(spend[i]);
        }
        for (uint256 i; i < queue.length; i++) {
            pool.queueFor(queue[i]);
        }
        if (payouts != released) _settleCash(market, payouts, released);
    }

    function abandon(uint256 id) external {
        Call storage c = _call(id);
        if (c.pinnedAt == 0 || block.timestamp < c.pinnedAt + SETTLE_DEADLINE) revert TooEarly();
        if (c.settled) revert AlreadySettled();
        if (c.voided) revert Voided();
        _void(id, c);
    }

    /// @notice TicketReclaimProof: cancel before the call time, or take an order back from a voided call. Never paused.
    function reclaim(uint256 id, uint256 slot, bytes32 orderNullifier, bytes32 refund, bytes calldata proof) external {
        Call storage c = _call(id);
        bool cancel = c.pinnedAt == 0 && !c.voided && block.timestamp < c.callTime;
        if (!cancel && !c.voided) revert NotCollecting();
        if (pool.spent(orderNullifier)) revert NoteSpent();
        bytes32 commitment = _slots[id][slot];
        if (commitment == 0) revert BadCount();
        bytes32[] memory inputs = new bytes32[](7);
        _market(inputs, 0, c.market);
        inputs[3] = commitment;
        inputs[4] = orderNullifier;
        inputs[5] = refund;
        inputs[6] = _b(_closes[id][slot].close);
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

    function calls(uint256 id) external view returns (Call memory) {
        return _calls[id];
    }

    function orderList(uint256 id) external view returns (bytes32[] memory) {
        return _slots[id];
    }

    function paid(uint32 market) external view returns (uint128[2] memory) {
        return _paid[market];
    }

    // --- owner ---------------------------------------------------------------

    function setScheduler(address account, bool allowed_) external onlyOwner {
        scheduler[account] = allowed_;
        emit SchedulerSet(account, allowed_);
    }

    /// Set once: PositionDesk can spend and add notes through positionHook.
    function setPositions(address positions_) external onlyOwner {
        if (positions != address(0)) revert BadCall();
        if (positions_ == address(0)) revert ZeroAddress();
        positions = positions_;
        emit PositionsSet(positions_);
    }

    function setFundingKeeper(address keeper_) external onlyOwner {
        fundingKeeper = keeper_;
        emit FundingKeeperSet(keeper_);
    }

    function setMinMargin(uint128 minMargin_) external onlyOwner {
        if (minMargin_ == 0 || minMargin_ >= 1 << 64) revert BadCount();
        minMargin = minMargin_;
        emit MinMarginSet(minMargin_);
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

    /// market, quote token, quote unit at inputs[at..at+2].
    function _market(bytes32[] memory inputs, uint256 at, uint32 market) private view {
        address quote = registry.market(market).quote;
        (, uint88 unit,) = pool.quotes(quote);
        inputs[at] = bytes32(uint256(market));
        inputs[at + 1] = bytes32(uint256(uint160(quote)));
        inputs[at + 2] = bytes32(uint256(unit));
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
        emit CallVoided(id);
    }

    function _checkAssociation(bytes32 aspRoot, bool moves) private view {
        IScreeningGate gate = pool.gate();
        if (aspRoot != 0) {
            if (address(gate) == address(0) || !gate.isAssociationRoot(aspRoot)) revert UnknownAssociationRoot();
        } else if (moves && address(gate) != address(0) && gate.associationRequired()) {
            revert AssociationRequired();
        }
    }

    function _verify(IProofVerifier verifier, bytes calldata proof, bytes32[] memory inputs) private {
        for (uint256 i; i < inputs.length; i++) {
            if (uint256(inputs[i]) >= FIELD) revert NotInField();
        }
        if (!verifier.verify(proof, inputs)) revert InvalidProof();
    }

    function _balance(address token) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this))); // balanceOf
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }

    function _transfer(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount)); // transfer
        if (!ok || token.code.length == 0 || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
    }

    function _leveraged(MarketRegistry.Kind kind) private pure returns (bool) {
        return kind == MarketRegistry.Kind.Ticket || kind == MarketRegistry.Kind.Perp;
    }

    function _b(bool v) private pure returns (bytes32) {
        return bytes32(uint256(v ? 1 : 0));
    }
}

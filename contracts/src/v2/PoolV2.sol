// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPriceFeed, IPrintRegistry, IProofVerifier, IScreeningGate} from "../Interfaces.sol";
import {MarketRegistry} from "./MarketRegistry.sol";

/// @title PoolV2 (Luminary V2): the note core and sealed spot calls
/// @notice Shielded pool of typed notes (circuits_v2/notes): asset, margin, position, ticket, Square Note and outcome
/// notes in one commitment tree, and the sealed spot calls of MarketRegistry's Spot markets. Same bytecode on Elysium
/// and HyperEVM.
///   deposit     — DepositProofV2: an asset or margin note holds exactly the asset and amount the pool received.
///   advanceTree — V1's TreeUpdateProof (the tree circuit does not care what a leaf holds).
///   transact    — TransactProofV2: up to two fungible notes (asset or margin, one kind, one asset) become two notes of
///                 the same kind, releasing an amount to a recipient and a fee to a relayer.
///   ragequit    — TransactProofV2 with the label public: a depositor takes value of their own deposit back to their own
///                 address. No owner, gate or pause can stop it.
///   schedule    — a scheduler opens a call of a listed Spot market at a call time.
///   placeOrder  — OrderValidityProofV2: an asset note's lock becomes a sealed order in a collecting call.
///   pin         — at the call time, anyone pins the reference and quote prices (or voids the call).
///   settleBatch — AuctionClearProofV2, one proof per 64-slot shard, all of a call's shards in one transaction: the
///                 shards chain their running state to one price and the call's outputs apply only once the last
///                 shard has verified. Up to 4 shards (256 orders) a call.
///   reclaim     — ReclaimProofV2: an order's owner takes the lock back (cancel while collecting; any time once the call
///                 is voided or abandoned, or when its settlement left the order out).
/// The guardian's pause blocks entries (deposits and orders) and never an exit.
contract PoolV2 {
    struct Verifiers {
        IProofVerifier deposit;
        IProofVerifier tree;
        IProofVerifier transact;
        IProofVerifier order;
        IProofVerifier clear;
        IProofVerifier reclaim;
    }

    struct Placement {
        bytes32 root;
        bytes32 nullifier;
        bytes32 feeNullifier; // 0 unless relayed
        bytes32 change;
        bytes32 feeChange; // 0 unless relayed
        bytes32 commitment;
        address relayer;
        uint256 fee; // native-coin wei, from the fee note
        bytes32 aspRoot; // association-set root both labels are proven in; 0 = none
    }

    /// One shard's public outputs (circuits_v2/auction_clear_v2), for its 64 slots in order.
    struct Shard {
        bytes32[64] fills;
        bytes32[64] residuals;
        bool[64] rolls;
        bytes32 stateOut;
    }

    struct Batch {
        uint256 pStar; // micro-USD per asset token
        uint256 crossedQty; // asset micro-units
        bytes32 feeNote;
        bool roll; // leftovers of rolling orders rest in `rollInto`; false = every leftover is refunded
        uint256 excluded; // slots left out (their order does not open): they clear to nothing and stay reclaimable
        Shard[] shards;
    }

    struct Quote {
        address feed; // AggregatorV3-shaped USD price, 8 decimals
        uint88 unit; // token base units per micro-unit, fixed once set
        uint32 maxAge; // a round older than this (seconds) is stale
    }

    struct Call {
        uint32 market; // MarketRegistry id
        uint64 callTime;
        uint64 pinnedAt; // 0 until pinned
        uint64 refUsd; // micro-USD per asset token, pinned
        uint64 quoteUsd; // micro-USD per quote token, pinned
        uint16 bandBps;
        uint16 feeBps;
        uint16 live; // orders resting in it (cancelled slots are free again)
        uint16 maxOrders; // the pool's order cap when the call was scheduled
        bool settled;
        bool voided; // stale price at pin, too few orders, halted, or abandoned: every order is reclaimable
        address asset;
        address quote;
    }

    struct Transaction {
        bytes32 root;
        bytes32 aspRoot; // association-set root the input label is proven in; 0 = none
        bytes32[2] nullifiers; // a dummy input still has a (unique) nullifier
        bytes32[2] outputs;
        uint8 kind; // KIND_ASSET or KIND_MARGIN
        address asset;
        uint256 released; // paid to `to`
        uint256 fee; // paid to `relayer`
        address to;
        address relayer;
    }

    uint8 public constant KIND_ASSET = 0;
    uint8 public constant KIND_MARGIN = 1;
    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 internal constant BATCH = 16; // circuits/tree_update M
    uint256 public constant CAPACITY = 1 << 20; // leaves per tree: circuits/lib DEPTH
    /// circuits/lib zeros()[DEPTH]
    bytes32 public constant EMPTY_ROOT = 0x01da7c268b18dfc969f3ae497fff3fef7909905d6bd3d40b212d1d1544e1be88;
    address public constant NATIVE = address(0);
    uint256 public constant MAX_DEPOSIT_FEE = 0.001 ether;
    uint256 public constant SHARD = 64; // circuits_v2/auction_clear_v2 N
    uint256 public constant MAX_ORDERS = 256; // its SHARDS * N
    uint16 public constant MAX_FEE_BPS = 100;
    uint256 public constant SETTLE_DEADLINE = 1 hours; // after the pin; past it the call can be abandoned
    uint256 internal constant MAX_PRICE = 1 << 48; // circuits_v2 MAX_PRICE (micro-USD): a higher price cannot be proven
    uint256 internal constant MAX_MIN_LOCK = 1 << 64; // order_validity_v2 MAX_LOCK
    uint32 internal constant MAX_QUOTE_AGE = 26 hours;

    IProofVerifier public immutable depositVerifier;
    IProofVerifier public immutable treeVerifier;
    IProofVerifier public immutable transactVerifier;
    IProofVerifier public immutable orderVerifier;
    IProofVerifier public immutable clearVerifier;
    IProofVerifier public immutable reclaimVerifier;
    MarketRegistry public immutable registry;
    IPrintRegistry public immutable prints;

    address public owner;
    address public pendingOwner;
    address public guardian; // pauses entries at once; only the owner resumes
    bool public entriesPaused;
    IScreeningGate public gate; // deposit screening and association roots; 0 = none
    mapping(address token => bool) public tokenAllowed; // what may be deposited (the native coin is address 0)
    mapping(address depositor => uint256) public depositNonce;
    uint256 public depositFee; // native-coin wei on top of every deposit, to feeRecipient
    address public feeRecipient;
    address public migrator; // the V1 → V2 Migrator: the only caller of depositFor (set once)
    /// Product modules (TicketDesk, SquareDesk): each verifies its own proofs, then spends notes and adds commitments
    /// here, and takes out only the token surplus its proven settlements left in the pool (to the hedge account). The
    /// owner (the 48-hour timelock) adds or removes one; a module can create notes, so every change is public first.
    mapping(address module => bool) public isModule;

    bytes32[] public commitments; // every queued commitment, in leaf order; leaf i sits in tree i / CAPACITY
    uint256 public treeSize;
    bytes32 public root;
    mapping(bytes32 root => bool) public knownRoot;
    mapping(bytes32 nullifier => bool) public spent;

    Call[] internal callList;
    mapping(uint256 id => bytes32[]) internal slots;
    mapping(uint256 id => uint256[]) internal freeSlots; // cancelled slots, reused before the list grows
    mapping(uint256 id => uint256) public excludedSlots; // per settled call: the slots its settlement left out
    mapping(address account => bool) public scheduler;
    mapping(address token => Quote) public quotes; // quote tokens and their feeds
    mapping(address token => uint256) public minLock; // smallest lock an order may hold, micro-units
    /// Orders a call scheduled from now on may hold, at most MAX_ORDERS. Its settlement gas grows about 8M a 64-order
    /// shard (2 shards 13.4M, 4 shards 32.6M: docs/v2-local-run.md), so a chain whose blocks hold 30M (HyperEVM's big
    /// blocks) caps calls at 192 orders, 3 shards; one transaction must settle the whole call.
    uint16 public maxOrders = uint16(MAX_ORDERS);
    bytes32 public feeOwner; // owner key of the settlement fee notes
    uint16 public feeBps;

    bool private transient entered;

    event Deposited(address indexed from, uint8 kind, address indexed asset, uint256 amount, bytes32 commitment, uint256 label);
    event Committed(uint256 indexed index, bytes32 commitment);
    event TreeAdvanced(bytes32 root, uint256 size);
    event Transacted(
        bytes32 indexed nullifier0, bytes32 indexed nullifier1, uint8 kind, address indexed asset, address to, uint256 released, address relayer, uint256 fee, bytes memo
    );
    event TokenSet(address indexed token, bool allowed);
    event MigratorSet(address migrator);
    event ModuleSet(address indexed module, bool allowed);
    event EntriesPausedSet(bool paused);
    event GuardianSet(address guardian);
    event GateSet(address gate);
    event DepositFeeSet(address recipient, uint256 fee);
    event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime);
    event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder);
    event OrderFeePaid(address indexed relayer, uint256 fee);
    event CallPinned(uint256 indexed id, uint256 refUsd, uint256 quoteUsd);
    event CallSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, uint256 excluded, bytes notes);
    event CallVoided(uint256 indexed id);
    event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled);
    event SchedulerSet(address indexed account, bool allowed);
    event QuoteSet(address indexed token, address feed, uint256 unit, uint256 maxAge);
    event MinLockSet(address indexed token, uint256 minLock);
    event FeeSet(bytes32 feeOwner, uint16 feeBps);
    event MaxOrdersSet(uint256 maxOrders);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotGuardian();
    error NotPendingOwner();
    error IsPaused();
    error Blocked();
    error AssetNotAllowed();
    error BadKind();
    error BadAmount();
    error BadCount();
    error BadFee();
    error ZeroAddress();
    error NotInField();
    error InvalidProof();
    error UnknownRoot();
    error NoteSpent();
    error UnknownAssociationRoot();
    error AssociationRequired();
    error TransferFailed();
    error Reentrancy();
    error NotMigrator();
    error NotModule();
    error AlreadySet();
    error NotScheduler();
    error MarketNotListed();
    error BadCall();
    error CallFull();
    error NotCollecting();
    error NotPinned();
    error AlreadySettled();
    error Voided();
    error TooEarly();

    constructor(address owner_, Verifiers memory v, MarketRegistry registry_, IPrintRegistry prints_) {
        if (
            owner_ == address(0) || address(v.deposit) == address(0) || address(v.tree) == address(0)
                || address(v.transact) == address(0) || address(v.order) == address(0) || address(v.clear) == address(0)
                || address(v.reclaim) == address(0) || address(registry_) == address(0) || address(prints_) == address(0)
        ) revert ZeroAddress();
        owner = owner_;
        depositVerifier = v.deposit;
        treeVerifier = v.tree;
        transactVerifier = v.transact;
        orderVerifier = v.order;
        clearVerifier = v.clear;
        reclaimVerifier = v.reclaim;
        registry = registry_;
        prints = prints_;
        root = EMPTY_ROOT;
        knownRoot[EMPTY_ROOT] = true;
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (entered) revert Reentrancy();
        entered = true;
        _;
        entered = false;
    }

    // --- notes ---------------------------------------------------------------

    /// @notice Deposit the native coin (asset 0, msg.value) or an allowed token into a new asset or margin note, plus
    /// `depositFee` in the native coin. The note must carry `depositLabel(msg.sender)`.
    function deposit(uint8 kind, address asset, uint256 amount, bytes32 commitment, bytes calldata proof) external payable nonReentrant {
        _deposit(msg.sender, kind, asset, amount, commitment, proof, msg.value != (asset == NATIVE ? amount : 0) + depositFee);
        if (depositFee != 0) _pay(NATIVE, feeRecipient, depositFee);
    }

    /// Takes `amount` of `asset` from the caller into a new note labelled for `depositor` (`badValue`: msg.value is wrong).
    function _deposit(address depositor, uint8 kind, address asset, uint256 amount, bytes32 commitment, bytes calldata proof, bool badValue) private {
        if (entriesPaused) revert IsPaused();
        if (kind != KIND_ASSET && kind != KIND_MARGIN) revert BadKind();
        if (address(gate) != address(0) && !gate.allowed(depositor)) revert Blocked();
        if (!tokenAllowed[asset]) revert AssetNotAllowed();
        if (amount == 0 || amount > type(uint128).max) revert BadAmount();
        if (badValue) revert BadAmount();

        uint256 label = depositLabel(depositor);
        depositNonce[depositor]++;
        bytes32[] memory inputs = new bytes32[](5);
        inputs[0] = commitment;
        inputs[1] = bytes32(uint256(kind));
        inputs[2] = bytes32(uint256(uint160(asset)));
        inputs[3] = bytes32(amount);
        inputs[4] = bytes32(label);
        _verify(depositVerifier, proof, inputs);

        if (asset != NATIVE) {
            uint256 before = _balanceOf(asset);
            _call(asset, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amount)); // transferFrom
            if (_balanceOf(asset) - before != amount) revert BadAmount(); // the note must hold exactly what arrived
        }
        _queue(commitment);
        emit Deposited(depositor, kind, asset, amount, commitment, label);
    }

    /// @notice Migrator or a module (LaneDesk): deposit value moved in from V1 or across the lane into a new note whose
    /// label belongs to `depositor` (the user's exit address), so screening applies to it and a ragequit pays it. Tokens
    /// come from the caller; no deposit fee.
    function depositFor(address depositor, uint8 kind, address asset, uint256 amount, bytes32 commitment, bytes calldata proof)
        external
        payable
        nonReentrant
    {
        if (msg.sender != migrator && !isModule[msg.sender]) revert NotMigrator();
        _deposit(depositor, kind, asset, amount, commitment, proof, msg.value != (asset == NATIVE ? amount : 0));
    }

    /// The label the next deposit from `depositor` carries. 0 and 1 are never labels (1 is the settlement fee label).
    function depositLabel(address depositor) public view returns (uint256) {
        return labelOf(depositor, depositNonce[depositor]);
    }

    /// The label of `depositor`'s deposit number `nonce`. It binds this chain and this pool, so a label from V1 or from
    /// the V2 pool on the other chain never collides with one here.
    function labelOf(address depositor, uint256 nonce) public view returns (uint256 label) {
        label = uint256(keccak256(abi.encode(block.chainid, address(this), depositor, nonce))) % FIELD;
        if (label < 2) label += 2;
    }

    /// @notice Append the next `count` queued commitments. Permissionless. A batch stays inside one tree.
    function advanceTree(uint256 count, bytes32 newRoot, bytes calldata proof) external {
        uint256 size = treeSize;
        uint256 index = size % CAPACITY;
        if (count == 0 || count > BATCH || size + count > commitments.length || index + count > CAPACITY) revert BadCount();

        bytes32[] memory inputs = new bytes32[](BATCH + 4);
        inputs[0] = index == 0 ? EMPTY_ROOT : root;
        inputs[1] = bytes32(index);
        for (uint256 i; i < count; i++) {
            inputs[2 + i] = commitments[size + i];
        }
        inputs[BATCH + 2] = bytes32(count);
        inputs[BATCH + 3] = newRoot;
        _verify(treeVerifier, proof, inputs);

        root = newRoot;
        knownRoot[newRoot] = true;
        treeSize = size + count;
        emit TreeAdvanced(newRoot, size + count);
    }

    /// @notice Spend up to two fungible notes into two new notes of the same kind, releasing `released` to `to` and `fee`
    /// to `relayer`. Never paused. `memo` carries the outputs sealed to their owners.
    function transact(Transaction calldata t, bytes calldata proof, bytes calldata memo) external nonReentrant {
        _checkAssociation(t.aspRoot, t.released != 0 || t.fee != 0);
        _transact(t, proof, memo, 0);
    }

    /// @notice Exit without an association proof: the depositor of deposit `nonce` takes value descending from it back to
    /// their own address (`t.to`). Reveals which deposit the value came from. No relayer fee; never paused.
    function ragequit(Transaction calldata t, uint256 nonce, bytes calldata proof, bytes calldata memo) external nonReentrant {
        if (t.aspRoot != 0 || t.fee != 0 || t.released == 0 || nonce >= depositNonce[t.to]) revert BadAmount();
        _transact(t, proof, memo, labelOf(t.to, nonce));
    }

    function _transact(Transaction calldata t, bytes calldata proof, bytes calldata memo, uint256 publicLabel) private {
        if (t.kind != KIND_ASSET && t.kind != KIND_MARGIN) revert BadKind();
        if (!knownRoot[t.root]) revert UnknownRoot();
        if (t.nullifiers[0] == t.nullifiers[1] || spent[t.nullifiers[0]] || spent[t.nullifiers[1]]) revert NoteSpent();
        if (t.released > type(uint128).max || t.fee > type(uint128).max) revert BadAmount();
        if ((t.released != 0 && t.to == address(0)) || (t.fee != 0 && t.relayer == address(0))) revert ZeroAddress();

        bytes32[] memory inputs = new bytes32[](12);
        inputs[0] = t.root;
        inputs[1] = t.aspRoot;
        inputs[2] = t.nullifiers[0];
        inputs[3] = t.nullifiers[1];
        inputs[4] = t.outputs[0];
        inputs[5] = t.outputs[1];
        inputs[6] = bytes32(uint256(t.kind));
        inputs[7] = bytes32(uint256(uint160(t.asset)));
        inputs[8] = bytes32(t.released);
        inputs[9] = bytes32(t.fee);
        inputs[10] = context(t.to, t.relayer, t.fee);
        inputs[11] = bytes32(publicLabel);
        _verify(transactVerifier, proof, inputs);

        spent[t.nullifiers[0]] = true;
        spent[t.nullifiers[1]] = true;
        _queue(t.outputs[0]);
        _queue(t.outputs[1]);
        if (t.released != 0) _pay(t.asset, t.to, t.released);
        if (t.fee != 0) _pay(t.asset, t.relayer, t.fee);
        emit Transacted(t.nullifiers[0], t.nullifiers[1], t.kind, t.asset, t.to, t.released, t.relayer, t.fee, memo);
    }

    /// Binds a transaction proof to this chain, this pool, its recipient, relayer and fee.
    function context(address to, address relayer, uint256 fee) public view returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode(block.chainid, address(this), to, relayer, fee))) % FIELD);
    }

    function commitmentCount() external view returns (uint256) {
        return commitments.length;
    }

    // --- sealed spot calls ---------------------------------------------------

    /// @notice Open a call of Spot market `marketId` at `callTime`. Schedulers only.
    function schedule(uint32 marketId, uint64 callTime) external returns (uint256 id) {
        if (!scheduler[msg.sender]) revert NotScheduler();
        MarketRegistry.Market memory m = registry.market(marketId);
        if (!m.listed) revert MarketNotListed();
        if (
            m.kind != MarketRegistry.Kind.Spot || m.refSource != MarketRegistry.RefSource.Chainlink || quotes[m.quote].unit == 0
                || m.asset == m.quote || callTime <= block.timestamp
        ) revert BadCall();
        id = callList.length;
        Call storage c = callList.push();
        c.market = marketId;
        c.callTime = callTime;
        c.bandBps = m.bandBps;
        c.feeBps = feeBps;
        c.maxOrders = maxOrders;
        c.asset = m.asset;
        c.quote = m.quote;
        emit CallScheduled(id, marketId, callTime);
    }

    /// @notice Lock part of an asset note into an order in collecting call `id`. The pool only sees the order
    /// commitment; the order travels sealed to the operator key in `sealedOrder`. A relayed order (fee > 0) pays its
    /// relayer in the native coin from a separate note, so the fee reveals nothing about the side. Where the gate requires
    /// association, both notes' labels are proven in a current association root. An entry: the guardian's pause stops it.
    function placeOrder(uint256 id, Placement calldata p, bytes calldata proof, bytes calldata sealedOrder) external nonReentrant {
        if (entriesPaused) revert IsPaused();
        Call storage c = _getCall(id);
        if (block.timestamp >= c.callTime || c.voided) revert NotCollecting();
        if (!registry.isListed(c.market)) revert MarketNotListed(); // a halted market takes no orders
        _checkAssociation(p.aspRoot, true);
        if (!knownRoot[p.root]) revert UnknownRoot();
        if (spent[p.nullifier]) revert NoteSpent();
        if (p.fee > type(uint128).max) revert BadAmount();
        if (p.fee != 0) {
            if (p.relayer == address(0)) revert ZeroAddress();
            if (p.feeNullifier == p.nullifier || spent[p.feeNullifier]) revert NoteSpent();
        } else if (p.feeNullifier != 0 || p.feeChange != 0) {
            revert BadFee();
        }
        if (p.commitment == 0) revert BadCount(); // 0 marks an empty slot

        bytes32[] memory inputs = new bytes32[](15);
        inputs[0] = p.root;
        inputs[1] = p.nullifier;
        inputs[2] = p.feeNullifier;
        inputs[3] = p.change;
        inputs[4] = p.feeChange;
        _pair(inputs, 5, c);
        inputs[9] = p.commitment;
        inputs[10] = bytes32(p.fee);
        inputs[11] = placementContext(id, p.relayer, p.fee, keccak256(sealedOrder));
        inputs[12] = p.aspRoot;
        inputs[13] = bytes32(minLock[c.asset]);
        inputs[14] = bytes32(minLock[c.quote]);
        _verify(orderVerifier, proof, inputs);

        spent[p.nullifier] = true;
        _queue(p.change);
        if (p.fee != 0) {
            spent[p.feeNullifier] = true;
            _queue(p.feeChange);
            _pay(NATIVE, p.relayer, p.fee);
            emit OrderFeePaid(p.relayer, p.fee);
        }
        _rest(id, c, p.commitment, sealedOrder);
    }

    /// Binds an order proof to this chain, this pool, its call, relayer, fee and sealed order.
    function placementContext(uint256 id, address relayer, uint256 fee, bytes32 sealedHash) public view returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode(block.chainid, address(this), id, relayer, fee, sealedHash))) % FIELD);
    }

    /// @notice At the call time, pin the reference and quote prices. Permissionless. A stale, missing or unprovable price,
    /// fewer orders than the market's minimum, or a halted market voids the call: its orders are reclaimable at once.
    function pin(uint256 id) external {
        Call storage c = _getCall(id);
        if (block.timestamp < c.callTime) revert TooEarly();
        if (c.pinnedAt != 0 || c.voided) revert Voided();
        c.pinnedAt = uint64(block.timestamp);
        MarketRegistry.Market memory m = registry.market(c.market);
        Quote memory q = quotes[c.quote];
        (uint256 refUsd, bool refOk) = _price(m.feed, m.maxAge);
        (uint256 quoteUsd, bool quoteOk) = _price(q.feed, q.maxAge);
        uint256 needed = m.minParticipants == 0 ? 1 : m.minParticipants;
        if (!refOk || !quoteOk || c.live < needed || !m.listed) {
            _void(id, c);
            return;
        }
        c.refUsd = uint64(refUsd);
        c.quoteUsd = uint64(quoteUsd);
        emit CallPinned(id, refUsd, quoteUsd);
    }

    /// @notice Settle pinned call `id` with one proof per 64-slot shard, in slot order, in one transaction. Permissionless;
    /// `notes` carries the outputs sealed to their owners. With `b.roll`, rolled orders rest in `rollInto`, a collecting
    /// call of the same market with room for them; without it every leftover is refunded. Only a scheduler may leave
    /// slots out (`b.excluded`, for orders whose sealed opening does not open their commitment): those clear to nothing
    /// and their owners reclaim the lock.
    function settleBatch(uint256 id, Batch calldata b, bytes[] calldata proofs, uint256 rollInto, bytes calldata notes) external nonReentrant {
        Call storage c = _getCall(id);
        if (c.pinnedAt == 0) revert NotPinned();
        if (c.settled) revert AlreadySettled();
        if (c.voided) revert Voided();
        if (b.excluded != 0 && !scheduler[msg.sender]) revert NotScheduler();
        _verifyShards(c, slots[id], b, proofs);

        c.settled = true;
        c.live = 0;
        excludedSlots[id] = b.excluded;
        _applyOutputs(id, c, b, rollInto);
        _queue(b.feeNote);
        prints.record(id, c.asset, b.pStar, b.crossedQty);
        emit CallSettled(id, b.pStar, b.crossedQty, b.excluded, notes);
    }

    /// One proof per 64-slot shard, in order; each opens the state the previous one closed (0 for the first).
    function _verifyShards(Call storage c, bytes32[] storage list, Batch calldata b, bytes[] calldata proofs) private {
        uint256 n = list.length;
        uint256 count = n == 0 ? 1 : (n + SHARD - 1) / SHARD;
        if (b.shards.length != count || proofs.length != count) revert BadCount();
        bytes32 state;
        for (uint256 k; k < count; k++) {
            _verify(clearVerifier, proofs[k], _shardInputs(c, list, b, k, state));
            state = b.shards[k].stateOut;
        }
    }

    /// Every order's fill, and its refund or rolled order; an empty or excluded slot has none (the proof fixed them to 0).
    function _applyOutputs(uint256 id, Call storage c, Batch calldata b, uint256 rollInto) private {
        bytes32[] storage list = slots[id];
        Call storage target = b.roll ? _rollTarget(c, rollInto) : c;
        uint256 n = list.length;
        for (uint256 i; i < n; i++) {
            if (list[i] == 0 || (b.excluded >> i) & 1 == 1) continue;
            Shard calldata s = b.shards[i / SHARD];
            _queue(s.fills[i % SHARD]);
            if (s.rolls[i % SHARD]) _rest(rollInto, target, s.residuals[i % SHARD], "");
            else _queue(s.residuals[i % SHARD]);
        }
    }

    /// auction_clear_v2 public inputs of shard `k`, in circuit order.
    function _shardInputs(Call storage c, bytes32[] storage list, Batch calldata b, uint256 k, bytes32 stateIn)
        private
        view
        returns (bytes32[] memory inputs)
    {
        Shard calldata s = b.shards[k];
        bool last = k + 1 == b.shards.length;
        inputs = new bytes32[](16 + 4 * SHARD);
        _pair(inputs, 0, c);
        inputs[4] = bytes32(uint256(c.refUsd));
        inputs[5] = bytes32(uint256(c.bandBps));
        inputs[6] = bytes32(uint256(c.quoteUsd));
        inputs[7] = bytes32(uint256(c.feeBps));
        inputs[8] = bytes32(b.pStar);
        inputs[9] = bytes32(b.crossedQty);
        for (uint256 j; j < SHARD; j++) {
            uint256 slot = k * SHARD + j;
            if (slot < list.length && (b.excluded >> slot) & 1 == 0) inputs[10 + j] = list[slot]; // excluded proves as empty
            inputs[10 + SHARD + j] = s.fills[j];
            inputs[10 + 2 * SHARD + j] = s.residuals[j];
            inputs[10 + 3 * SHARD + j] = bytes32(uint256(s.rolls[j] ? 1 : 0));
        }
        inputs[10 + 4 * SHARD] = feeOwner;
        inputs[11 + 4 * SHARD] = last ? b.feeNote : bytes32(0);
        inputs[12 + 4 * SHARD] = bytes32(uint256(b.roll ? 1 : 0));
        inputs[13 + 4 * SHARD] = stateIn;
        inputs[14 + 4 * SHARD] = s.stateOut;
        inputs[15 + 4 * SHARD] = bytes32(uint256(last ? 1 : 0));
    }

    /// @notice Void a pinned call nobody settled within SETTLE_DEADLINE. Its orders become reclaimable and it can never
    /// be settled. Permissionless, so the operator cannot hold locks hostage.
    function abandon(uint256 id) external {
        Call storage c = _getCall(id);
        if (c.pinnedAt == 0 || block.timestamp < c.pinnedAt + SETTLE_DEADLINE) revert TooEarly();
        if (c.settled) revert AlreadySettled();
        if (c.voided) revert Voided();
        _void(id, c);
    }

    /// @notice Take the lock of the order in `slot` back as a note (ReclaimProofV2): a cancel before the call time, a
    /// reclaim once the call was voided, or of an order its settlement left out. Never paused.
    /// ponytail: no relayer, so the sender's address is linked to the reclaimed order; add a relayed path later.
    function reclaim(uint256 id, uint256 slot, bytes32 orderNullifier, bytes32 refund, bytes calldata proof) external nonReentrant {
        Call storage c = _getCall(id);
        bool cancel = c.pinnedAt == 0 && !c.voided && block.timestamp < c.callTime;
        bool leftOut = c.settled && slot < MAX_ORDERS && (excludedSlots[id] >> slot) & 1 == 1;
        if (!cancel && !c.voided && !leftOut) revert NotCollecting();
        if (spent[orderNullifier]) revert NoteSpent();
        bytes32 commitment = slots[id][slot];
        if (commitment == 0) revert BadCount();

        bytes32[] memory inputs = new bytes32[](7);
        _pair(inputs, 0, c);
        inputs[4] = commitment;
        inputs[5] = orderNullifier;
        inputs[6] = refund;
        _verify(reclaimVerifier, proof, inputs);

        spent[orderNullifier] = true;
        if (cancel) {
            slots[id][slot] = 0;
            freeSlots[id].push(slot);
            c.live--;
        }
        _queue(refund);
        emit OrderReclaimed(id, slot, commitment, cancel);
    }

    /// @notice Module only: mark `nullifier` spent (the module has verified the proof that spends it).
    function spendFor(bytes32 nullifier) external {
        if (!isModule[msg.sender]) revert NotModule();
        if (spent[nullifier]) revert NoteSpent();
        spent[nullifier] = true;
    }

    /// @notice Module only: add `commitment` to the queue (an output of a proof the module has verified).
    function queueFor(bytes32 commitment) external {
        if (!isModule[msg.sender]) revert NotModule();
        _queue(commitment);
    }

    /// @notice Module only: pay `amount` of `token` to `to`. The module bounds it by the surplus its proofs showed.
    function moduleWithdraw(address token, address to, uint256 amount) external nonReentrant {
        if (!isModule[msg.sender]) revert NotModule();
        _pay(token, to, amount);
    }

    /// Call `id`: its market, pair, call time, pinned prices and state.
    function calls(uint256 id) external view returns (Call memory) {
        return callList[id];
    }

    function callCount() external view returns (uint256) {
        return callList.length;
    }

    /// Call `id`'s order commitments in slot order; 0 = an empty (cancelled) slot.
    function orderList(uint256 id) external view returns (bytes32[] memory) {
        return slots[id];
    }

    // --- owner and guardian ----------------------------------------------------

    function setScheduler(address account, bool allowed_) external onlyOwner {
        scheduler[account] = allowed_;
        emit SchedulerSet(account, allowed_);
    }

    /// A quote token's feed and staleness can change; its unit is fixed once set (open orders are denominated in it).
    function setQuote(address token, address feed, uint88 unit, uint32 maxAge) external onlyOwner {
        uint88 cur = quotes[token].unit;
        if (feed == address(0) || unit == 0 || (cur != 0 && cur != unit) || maxAge == 0 || maxAge > MAX_QUOTE_AGE) revert BadCall();
        quotes[token] = Quote(feed, unit, maxAge);
        emit QuoteSet(token, feed, unit, maxAge);
    }

    function setMinLock(address token, uint256 minLock_) external onlyOwner {
        if (minLock_ >= MAX_MIN_LOCK) revert BadAmount();
        minLock[token] = minLock_;
        emit MinLockSet(token, minLock_);
    }

    /// Calls scheduled from now on take this fee; scheduled calls keep theirs.
    function setFee(bytes32 feeOwner_, uint16 feeBps_) external onlyOwner {
        if (uint256(feeOwner_) >= FIELD || feeBps_ > MAX_FEE_BPS) revert BadFee();
        feeOwner = feeOwner_;
        feeBps = feeBps_;
        emit FeeSet(feeOwner_, feeBps_);
    }

    /// Calls scheduled from now on hold at most `maxOrders_` orders (1..MAX_ORDERS); scheduled calls keep theirs.
    function setMaxOrders(uint256 maxOrders_) external onlyOwner {
        if (maxOrders_ == 0 || maxOrders_ > MAX_ORDERS) revert BadCount();
        maxOrders = uint16(maxOrders_);
        emit MaxOrdersSet(maxOrders_);
    }

    /// Allow or stop deposits of `token` (address 0 = the native coin). Notes already in the pool are unaffected.
    function setToken(address token, bool allowed_) external onlyOwner {
        tokenAllowed[token] = allowed_;
        emit TokenSet(token, allowed_);
    }

    /// Set once: the Migrator may deposit for others, so replacing it would let the owner label deposits for anyone.
    function setMigrator(address migrator_) external onlyOwner {
        if (migrator != address(0)) revert AlreadySet();
        if (migrator_ == address(0)) revert ZeroAddress();
        migrator = migrator_;
        emit MigratorSet(migrator_);
    }

    function setModule(address module_, bool allowed) external onlyOwner {
        if (module_ == address(0)) revert ZeroAddress();
        isModule[module_] = allowed;
        emit ModuleSet(module_, allowed);
    }

    function setGate(IScreeningGate gate_) external onlyOwner {
        gate = gate_;
        emit GateSet(address(gate_));
    }

    function setDepositFee(address recipient, uint256 fee) external onlyOwner {
        if (fee > MAX_DEPOSIT_FEE) revert BadFee();
        if (fee != 0 && recipient == address(0)) revert ZeroAddress();
        feeRecipient = recipient;
        depositFee = fee;
        emit DepositFeeSet(recipient, fee);
    }

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @notice Guardian (or owner): stop entries now. Every exit (transact, ragequit) stays open.
    function pauseEntries() external {
        if (msg.sender != guardian && msg.sender != owner) revert NotGuardian();
        entriesPaused = true;
        emit EntriesPausedSet(true);
    }

    /// Only the owner (the timelock) resumes entries.
    function resumeEntries() external onlyOwner {
        entriesPaused = false;
        emit EntriesPausedSet(false);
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

    // --- internals -------------------------------------------------------------

    function _getCall(uint256 id) private view returns (Call storage c) {
        if (id >= callList.length) revert BadCall();
        c = callList[id];
    }

    /// asset, asset unit, quote, quote unit at inputs[at..at+3] (every V2 call circuit takes them in this order).
    function _pair(bytes32[] memory inputs, uint256 at, Call storage c) private view {
        inputs[at] = bytes32(uint256(uint160(c.asset)));
        inputs[at + 1] = bytes32(uint256(registry.market(c.market).unit));
        inputs[at + 2] = bytes32(uint256(uint160(c.quote)));
        inputs[at + 3] = bytes32(uint256(quotes[c.quote].unit));
    }

    /// A rolled order's next call: same market, listed, still collecting (_rest checks it has room).
    function _rollTarget(Call storage from, uint256 id) private view returns (Call storage c) {
        c = _getCall(id);
        if (c.market != from.market || c.voided || block.timestamp >= c.callTime) revert BadCall();
        if (!registry.isListed(c.market)) revert MarketNotListed();
    }

    /// Rests an order in the call's first free slot: a cancelled one, else a new one.
    function _rest(uint256 id, Call storage c, bytes32 commitment, bytes memory sealedOrder) private {
        if (c.live >= c.maxOrders) revert CallFull();
        bytes32[] storage list = slots[id];
        uint256[] storage free = freeSlots[id];
        uint256 slot;
        if (free.length != 0) {
            slot = free[free.length - 1];
            free.pop();
            list[slot] = commitment;
        } else {
            slot = list.length;
            list.push(commitment);
        }
        c.live++;
        emit OrderResting(id, slot, commitment, sealedOrder);
    }

    function _void(uint256 id, Call storage c) private {
        c.voided = true;
        emit CallVoided(id);
    }

    /// A feed's USD price in micro-USD, or not ok when older than `maxAge`, non-positive, failing or too high to prove.
    function _price(address feed, uint256 maxAge) private view returns (uint256 usd, bool ok) {
        try IPriceFeed(feed).latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
            ok = answer >= 100 && updatedAt <= block.timestamp && block.timestamp - updatedAt <= maxAge && uint256(answer) / 100 < MAX_PRICE;
            if (ok) usd = uint256(answer) / 100; // 8 -> 6 decimals
        } catch {
            ok = false;
        }
    }

    function _checkAssociation(bytes32 aspRoot, bool moves) private view {
        if (aspRoot != 0) {
            if (address(gate) == address(0) || !gate.isAssociationRoot(aspRoot)) revert UnknownAssociationRoot();
        } else if (moves && address(gate) != address(0) && gate.associationRequired()) {
            revert AssociationRequired();
        }
    }

    /// Inputs must be canonical field elements, or one nullifier could be spent twice as x and x + p.
    function _verify(IProofVerifier verifier, bytes calldata proof, bytes32[] memory inputs) private {
        for (uint256 i; i < inputs.length; i++) {
            if (uint256(inputs[i]) >= FIELD) revert NotInField();
        }
        if (!verifier.verify(proof, inputs)) revert InvalidProof();
    }

    function _queue(bytes32 commitment) private {
        uint256 index = commitments.length;
        commitments.push(commitment);
        emit Committed(index, commitment);
    }

    function _pay(address asset, address to, uint256 amount) private {
        if (asset == NATIVE) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _call(asset, abi.encodeWithSelector(0xa9059cbb, to, amount)); // transfer
        }
    }

    /// Tolerates tokens that return nothing; rejects false returns and non-contracts.
    function _call(address token, bytes memory data) private {
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
    }

    function _balanceOf(address token) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this))); // balanceOf
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }
}

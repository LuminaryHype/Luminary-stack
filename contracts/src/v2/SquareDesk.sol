// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IProofVerifier, IScreeningGate} from "../Interfaces.sol";
import {MarketRegistry} from "./MarketRegistry.sol";
import {PoolV2} from "./PoolV2.sol";
import {SquareVault} from "./SquareVault.sol";

/// @title SquareDesk (Luminary V2, HyperEVM)
/// @notice Square calls: a pool module (PoolV2.isModule) and SquareVault's settler. Sealed mint and redeem orders rest in
/// a call; at the call time the vault's note value is pinned and every order settles at it (SquareClearProof), less the
/// fee, or comes back if its limit is missed. Orders are placed before the value is known, so nobody trades against a
/// stale price.
///   placeOrder — SquareOrderProof (mint from a margin note, or redeem from a Square note; which stays private). The
///                market's halt stops placements and voids calls at the pin; the pool's entry pause cannot tell a
///                redemption (an exit) from a mint, so it does not apply here.
///   pin        — accrues the vault and pins one note's value, or voids the call (no price, too few orders, halted).
///   settle     — every shard in one transaction; then the vault counts the notes minted and redeemed (its cap applies)
///                and records the call's mark.
/// Cash: mints' quote stays in the pool as the market's collateral; redemptions are paid from it first and from this
/// contract's buffer (refilled by CoreDesk from the hedge) beyond it. Collateral above the notes' live value can only
/// be sent to CoreDesk, to cover the hedge.
contract SquareDesk {
    struct Verifiers {
        IProofVerifier order;
        IProofVerifier clear;
        IProofVerifier reclaim;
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
        bytes32[64] refunds;
        bytes32 stateOut;
    }

    struct Call {
        uint32 market;
        uint64 callTime;
        uint64 pinnedAt;
        uint128 value; // pinned, micro-USD per note
        uint16 feeBps;
        uint16 live;
        bool settled;
        bool voided;
    }

    uint256 public constant SHARD = 64;
    uint256 public constant MAX_ORDERS = 256;
    uint256 public constant SETTLE_DEADLINE = 2 hours;
    uint16 public constant MAX_FEE_BPS = 100;
    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    PoolV2 public immutable pool;
    MarketRegistry public immutable registry;
    SquareVault public immutable vault;
    IProofVerifier public immutable orderVerifier;
    IProofVerifier public immutable clearVerifier;
    IProofVerifier public immutable reclaimVerifier;

    address public owner;
    address public pendingOwner;
    mapping(address account => bool) public scheduler;
    uint16 public feeBps;
    uint128[2] public minAmount = [uint128(25e6), uint128(1000)]; // a mint's quote, a redemption's note micro-units
    mapping(uint32 market => uint256) public collateral; // quote micro-units in the pool behind the market's notes

    Call[] internal _calls;
    mapping(uint256 id => bytes32[]) internal _slots;
    mapping(uint256 id => uint256[]) internal _free;

    event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime);
    event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder);
    event CallPinned(uint256 indexed id, uint256 value);
    event CallSettled(uint256 indexed id, uint256 value, uint256 minted, uint256 redeemed, uint256 quoteIn, uint256 quoteOut, bytes notes);
    event CallVoided(uint256 indexed id);
    event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled);
    event SurplusReleased(uint32 indexed market, uint256 amount);
    event SchedulerSet(address indexed account, bool allowed);
    event FeeSet(uint16 feeBps);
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
    error AlreadySettled();
    error Voided();
    error TooEarly();
    error CallFull();
    error UnknownRoot();
    error NoteSpent();
    error BadCount();
    error BadFee();
    error BufferShort();
    error OverSurplus();
    error UnknownAssociationRoot();
    error AssociationRequired();
    error InvalidProof();
    error NotInField();
    error TransferFailed();

    constructor(address owner_, PoolV2 pool_, SquareVault vault_, Verifiers memory v) {
        if (
            owner_ == address(0) || address(pool_) == address(0) || address(vault_) == address(0) || address(v.order) == address(0)
                || address(v.clear) == address(0) || address(v.reclaim) == address(0)
        ) revert ZeroAddress();
        owner = owner_;
        pool = pool_;
        registry = pool_.registry();
        vault = vault_;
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
        (, uint88 unit,) = pool.quotes(m.quote);
        if (m.kind != MarketRegistry.Kind.Square || vault.squares(market).scale == 0 || unit == 0 || callTime <= block.timestamp) revert BadCall();
        id = _calls.length;
        Call storage c = _calls.push();
        c.market = market;
        c.callTime = callTime;
        c.feeBps = feeBps;
        emit CallScheduled(id, market, callTime);
    }

    function placeOrder(uint256 id, Placement calldata p, bytes calldata proof, bytes calldata sealedOrder) external {
        Call storage c = _call(id);
        if (block.timestamp >= c.callTime || c.voided) revert NotCollecting();
        if (!registry.isListed(c.market)) revert MarketNotListed();
        IScreeningGate gate = pool.gate();
        if (p.aspRoot != 0) {
            if (address(gate) == address(0) || !gate.isAssociationRoot(p.aspRoot)) revert UnknownAssociationRoot();
        } else if (address(gate) != address(0) && gate.associationRequired()) {
            revert AssociationRequired();
        }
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
        uint256 v;
        try vault.value(c.market, 1e6) returns (uint256 value_) {
            v = value_;
        } catch {}
        if (v == 0 || v >= 1 << 64 || c.live < (m.minParticipants == 0 ? 1 : m.minParticipants) || !m.listed) return _void(id, c);
        c.value = uint128(v);
        emit CallPinned(id, v);
    }

    /// @notice Settle pinned call `id`: one SquareClearProof per shard, in order; `totals` are the call's minted and
    /// redeemed note micro-units and quote in and out, proven by the last shard.
    function settle(uint256 id, Shard[] calldata shards, bytes[] calldata proofs, uint256[4] calldata totals, bytes calldata notes) external {
        Call storage c = _call(id);
        if (c.pinnedAt == 0) revert NotPinned();
        if (c.settled) revert AlreadySettled();
        if (c.voided) revert Voided();
        _verifyShards(id, c, shards, proofs, totals);
        c.settled = true;
        c.live = 0;
        _applyOutputs(id, shards);
        if (totals[0] != 0) vault.onMint(c.market, totals[0]);
        if (totals[1] != 0) vault.onRedeem(c.market, totals[1]);
        vault.recordMark(c.market, c.value);
        _settleCash(c.market, totals[2], totals[3]);
        emit CallSettled(id, c.value, totals[0], totals[1], totals[2], totals[3], notes);
    }

    function _verifyShards(uint256 id, Call storage c, Shard[] calldata shards, bytes[] calldata proofs, uint256[4] calldata totals) private {
        uint256 n = _slots[id].length;
        uint256 count = n == 0 ? 1 : (n + SHARD - 1) / SHARD;
        if (shards.length != count || proofs.length != count) revert BadCount();
        bytes32 state;
        for (uint256 k; k < count; k++) {
            _verify(clearVerifier, proofs[k], _shardInputs(id, c, shards[k], k, k + 1 == count, state, totals));
            state = shards[k].stateOut;
        }
    }

    function _applyOutputs(uint256 id, Shard[] calldata shards) private {
        uint256 n = _slots[id].length;
        for (uint256 i; i < n; i++) {
            Shard calldata s = shards[i / SHARD];
            if (s.fills[i % SHARD] != 0) pool.queueFor(s.fills[i % SHARD]);
            if (s.refunds[i % SHARD] != 0) pool.queueFor(s.refunds[i % SHARD]);
        }
    }

    function _shardInputs(uint256 id, Call storage c, Shard calldata s, uint256 k, bool last, bytes32 stateIn, uint256[4] calldata totals)
        private
        view
        returns (bytes32[] memory inputs)
    {
        inputs = new bytes32[](12 + 3 * SHARD);
        _market(inputs, 0, c.market);
        inputs[3] = bytes32(uint256(c.value));
        inputs[4] = bytes32(uint256(c.feeBps));
        bytes32[] storage list = _slots[id];
        for (uint256 j; j < SHARD; j++) {
            uint256 slot = k * SHARD + j;
            if (slot < list.length) inputs[5 + j] = list[slot];
            inputs[5 + SHARD + j] = s.fills[j];
            inputs[5 + 2 * SHARD + j] = s.refunds[j];
        }
        inputs[5 + 3 * SHARD] = stateIn;
        inputs[6 + 3 * SHARD] = s.stateOut;
        inputs[7 + 3 * SHARD] = bytes32(uint256(last ? 1 : 0));
        for (uint256 t; t < 4; t++) {
            inputs[8 + 3 * SHARD + t] = bytes32(last ? totals[t] : 0);
        }
    }

    /// Mints add to the market's collateral; redemptions are paid from it, and from the buffer beyond it.
    function _settleCash(uint32 market, uint256 quoteIn, uint256 quoteOut) private {
        uint256 have = collateral[market] + quoteIn;
        if (quoteOut > have) {
            (address quote, uint256 unit) = _quote(market);
            uint256 need = (quoteOut - have) * unit;
            if (_balance(quote) < need) revert BufferShort();
            _transfer(quote, address(pool), need);
            have = quoteOut;
        }
        collateral[market] = have - quoteOut;
    }

    /// @notice Scheduler: send collateral above the notes' live value to CoreDesk, to cover the hedge.
    function releaseSurplus(uint32 market, uint256 amount) external {
        if (!scheduler[msg.sender]) revert NotScheduler();
        uint256 liability = vault.value(market, vault.squares(market).units);
        uint256 held = collateral[market];
        if (held < liability || amount > held - liability) revert OverSurplus();
        collateral[market] = held - amount;
        (address quote, uint256 unit) = _quote(market);
        pool.moduleWithdraw(quote, address(vault.desk()), amount * unit);
        emit SurplusReleased(market, amount);
    }

    function abandon(uint256 id) external {
        Call storage c = _call(id);
        if (c.pinnedAt == 0 || block.timestamp < c.pinnedAt + SETTLE_DEADLINE) revert TooEarly();
        if (c.settled) revert AlreadySettled();
        if (c.voided) revert Voided();
        _void(id, c);
    }

    /// @notice SquareReclaimProof: cancel before the call time, or take an order back from a voided call.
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

    function calls(uint256 id) external view returns (Call memory) {
        return _calls[id];
    }

    function orderList(uint256 id) external view returns (bytes32[] memory) {
        return _slots[id];
    }

    // --- owner ---------------------------------------------------------------

    function setScheduler(address account, bool allowed_) external onlyOwner {
        scheduler[account] = allowed_;
        emit SchedulerSet(account, allowed_);
    }

    /// Calls scheduled from now on take this fee.
    function setFee(uint16 feeBps_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert BadFee();
        feeBps = feeBps_;
        emit FeeSet(feeBps_);
    }

    function setMinAmount(uint128 mintQuote, uint128 redeemUnits) external onlyOwner {
        if (mintQuote == 0 || redeemUnits == 0) revert BadCount();
        minAmount = [mintQuote, redeemUnits];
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

    function _quote(uint32 market) private view returns (address quote, uint256 unit) {
        quote = registry.market(market).quote;
        (, uint88 u,) = pool.quotes(quote);
        unit = u;
    }

    /// market, quote token, quote unit at inputs[at..at+2].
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
        emit CallVoided(id);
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
}

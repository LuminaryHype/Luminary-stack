// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IProofVerifier, IScreeningGate} from "../Interfaces.sol";
import {HyperCore} from "./HyperCore.sol";
import {MarketRegistry} from "./MarketRegistry.sol";
import {PoolV2} from "./PoolV2.sol";
import {RefReader} from "./RefReader.sol";
import {SpotLeg} from "./SpotLeg.sol";

/// @title SpotDeskH (Luminary V2, HyperEVM)
/// @notice Spot calls on the HyperEVM pool whose remainder trades on HyperCore (a pool module). Orders are
/// OrderValidityProofV2's; at the call the HyperCore spot price is pinned (RefReader); the scheduler sends the net to
/// SpotLeg, whose own balances tell what filled; then SpotClearProofH settles every order: the light side at the
/// reference, the heavy side at the blend of the reference and HyperCore's fill.
/// Tokens are conserved: on a net buy the bought asset comes from this desk's buffer (SpotLeg brings it from HyperCore)
/// into the pool, and the quote the buyers paid beyond what the sellers got goes to SpotLeg; on a net sell the reverse.
/// The limit sent to HyperCore leaves room for its fee (FEE_CAP_BPS), so the blended price stays within the slippage the
/// orders accepted.
contract SpotDeskH {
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
        bytes32[64] residuals;
        bytes32 stateOut;
    }

    struct Call {
        uint32 market;
        uint64 callTime;
        uint64 pinnedAt;
        uint64 refPx;
        uint16 live;
        bool settled;
        bool voided;
        bool hedged;
        bool netBuy;
        uint128 netAbs;
        uint256 intent; // SpotLeg intent id + 1
    }

    uint256 public constant SHARD = 64;
    uint256 public constant MAX_ORDERS = 256;
    uint256 public constant SETTLE_DEADLINE = 2 hours;
    uint16 public constant FEE_CAP_BPS = 10; // HyperCore's spot taker fee is below this
    uint256 internal constant BPS = 10_000;
    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    PoolV2 public immutable pool;
    MarketRegistry public immutable registry;
    RefReader public immutable ref;
    SpotLeg public immutable leg;
    IProofVerifier public immutable orderVerifier;
    IProofVerifier public immutable clearVerifier;
    IProofVerifier public immutable reclaimVerifier;

    address public owner;
    address public pendingOwner;
    mapping(address => bool) public scheduler;
    uint16 public slipBps = 30;

    Call[] internal _calls;
    mapping(uint256 id => bytes32[]) internal _slots;
    mapping(uint256 id => uint256[]) internal _free;

    event CallScheduled(uint256 indexed id, uint32 indexed market, uint256 callTime);
    event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder);
    event CallPinned(uint256 indexed id, uint256 refPx);
    event CallHedged(uint256 indexed id, int256 net, uint256 intent);
    event CallSettled(uint256 indexed id, uint256 filled, uint256 avgPx, uint256 paid, uint256 received, bytes notes);
    event CallVoided(uint256 indexed id);
    event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled);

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
    error BadCount();
    error IntentOpen();
    error BufferShort();
    error IsPaused();
    error UnknownAssociationRoot();
    error AssociationRequired();
    error InvalidProof();
    error NotInField();
    error TransferFailed();

    constructor(address owner_, PoolV2 pool_, RefReader ref_, SpotLeg leg_, Verifiers memory v) {
        if (owner_ == address(0) || address(pool_) == address(0) || address(ref_) == address(0) || address(leg_) == address(0)) revert ZeroAddress();
        if (address(v.order) == address(0) || address(v.clear) == address(0) || address(v.reclaim) == address(0)) revert ZeroAddress();
        owner = owner_;
        pool = pool_;
        registry = pool_.registry();
        ref = ref_;
        leg = leg_;
        orderVerifier = v.order;
        clearVerifier = v.clear;
        reclaimVerifier = v.reclaim;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    function schedule(uint32 market, uint64 callTime) external returns (uint256 id) {
        if (!scheduler[msg.sender]) revert NotScheduler();
        MarketRegistry.Market memory m = registry.market(market);
        if (!m.listed) revert MarketNotListed();
        if (m.kind != MarketRegistry.Kind.Spot || m.refSource != MarketRegistry.RefSource.HyperCore || callTime <= block.timestamp) revert BadCall();
        id = _calls.length;
        Call storage c = _calls.push();
        c.market = market;
        c.callTime = callTime;
        emit CallScheduled(id, market, callTime);
    }

    /// Binds an order proof to this desk, its call and sealed order (no relayer: orders here are self-submitted).
    function placementContext(uint256 id, bytes32 sealedHash) public view returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode(block.chainid, address(this), id, address(0), uint256(0), sealedHash))) % FIELD);
    }

    function placeOrder(uint256 id, Placement calldata p, bytes calldata proof, bytes calldata sealedOrder) external {
        Call storage c = _call(id);
        if (block.timestamp >= c.callTime || c.voided) revert NotCollecting();
        if (pool.entriesPaused()) revert IsPaused();
        if (!registry.isListed(c.market)) revert MarketNotListed();
        IScreeningGate gate = pool.gate();
        if (p.aspRoot != 0) {
            if (address(gate) == address(0) || !gate.isAssociationRoot(p.aspRoot)) revert UnknownAssociationRoot();
        } else if (address(gate) != address(0) && gate.associationRequired()) {
            revert AssociationRequired();
        }
        if (!pool.knownRoot(p.root)) revert UnknownRoot();
        if (p.commitment == 0) revert BadCount();
        MarketRegistry.Market memory m = registry.market(c.market);
        bytes32[] memory inputs = new bytes32[](15);
        inputs[0] = p.root;
        inputs[1] = p.nullifier;
        inputs[3] = p.change;
        _pair(inputs, 5, m);
        inputs[9] = p.commitment;
        inputs[11] = placementContext(id, keccak256(sealedOrder));
        inputs[12] = p.aspRoot;
        inputs[13] = bytes32(pool.minLock(m.asset));
        inputs[14] = bytes32(pool.minLock(m.quote));
        _verify(orderVerifier, proof, inputs);
        pool.spendFor(p.nullifier);
        pool.queueFor(p.change);
        if (c.live >= MAX_ORDERS) revert CallFull();
        uint256 slot;
        if (_free[id].length != 0) {
            slot = _free[id][_free[id].length - 1];
            _free[id].pop();
            _slots[id][slot] = p.commitment;
        } else {
            slot = _slots[id].length;
            _slots[id].push(p.commitment);
        }
        c.live++;
        emit OrderResting(id, slot, p.commitment, sealedOrder);
    }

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

    /// @notice Scheduler: record the call's net (B − S; the last shard proves it) and send it, in whole lots, to SpotLeg
    /// at the reference ± (slippage less HyperCore's fee).
    function hedge(uint256 id, int256 net) external {
        if (!scheduler[msg.sender]) revert NotScheduler();
        Call storage c = _call(id);
        if (c.pinnedAt == 0 || c.voided || c.settled) revert NotPinned();
        if (c.hedged) revert AlreadyHedged();
        uint256 abs = net < 0 ? uint256(-net) : uint256(net);
        if (abs > type(uint128).max) revert BadCount();
        c.hedged = true;
        c.netBuy = net > 0;
        c.netAbs = uint128(abs);
        uint32 spot = registry.market(c.market).coreIndex;
        uint256 lot = HyperCore.lot(HyperCore.tokenInfo(HyperCore.spotBase(spot)).szDecimals);
        uint256 sent = abs / lot * lot;
        if (sent != 0) {
            uint256 limit = net > 0
                ? uint256(c.refPx) * (BPS + slipBps) * (BPS - FEE_CAP_BPS) / BPS / BPS
                : uint256(c.refPx) * (BPS - slipBps) * (BPS + FEE_CAP_BPS) / BPS / BPS;
            c.intent = leg.openIntent(c.market, net > 0 ? int256(sent) : -int256(sent), uint64(limit)) + 1;
        }
        emit CallHedged(id, net, c.intent);
    }

    function settle(uint256 id, Shard[] calldata shards, bytes[] calldata proofs, uint256 paid, uint256 received, bytes calldata notes) external {
        Call storage c = _call(id);
        if (c.settled) revert AlreadySettled();
        if (c.voided) revert Voided();
        if (!c.hedged) revert NotHedged();
        uint256[4] memory x; // filled, avgPx, paid, received
        if (c.intent != 0) {
            SpotLeg.Intent memory t = leg.intents(c.intent - 1);
            if (t.status == SpotLeg.Status.Open) revert IntentOpen();
            (x[0], x[1]) = (t.filled, t.avgPx);
        }
        (x[2], x[3]) = (paid, received);
        _verifyShards(id, c, shards, proofs, x);
        c.settled = true;
        c.live = 0;
        uint256 n = _slots[id].length;
        for (uint256 i; i < n; i++) {
            pool.queueFor(shards[i / SHARD].fills[i % SHARD]);
            pool.queueFor(shards[i / SHARD].residuals[i % SHARD]);
        }
        _moveTokens(c, x);
        emit CallSettled(id, x[0], x[1], paid, received, notes);
    }

    function _verifyShards(uint256 id, Call storage c, Shard[] calldata shards, bytes[] calldata proofs, uint256[4] memory x) private {
        uint256 n = _slots[id].length;
        uint256 count = n == 0 ? 1 : (n + SHARD - 1) / SHARD;
        if (shards.length != count || proofs.length != count) revert BadCount();
        bytes32 state;
        for (uint256 k; k < count; k++) {
            _verify(clearVerifier, proofs[k], _shardInputs(id, c, shards[k], k, k + 1 == count, state, x));
            state = shards[k].stateOut;
        }
    }

    /// The net's tokens: in from this desk's buffer, out to SpotLeg.
    function _moveTokens(Call storage c, uint256[4] memory x) private {
        if (x[0] == 0) return; // crossed inside the pool only: nothing left HyperCore, buyers' rounding stays as dust
        MarketRegistry.Market memory m = registry.market(c.market);
        (, uint88 qUnit,) = pool.quotes(m.quote);
        if (c.netBuy) {
            _in(m.asset, x[0] * m.unit);
            pool.moduleWithdraw(m.quote, address(leg), (x[2] - x[3]) * qUnit);
        } else {
            _in(m.quote, (x[3] - x[2]) * qUnit);
            pool.moduleWithdraw(m.asset, address(leg), x[0] * m.unit);
        }
    }

    function _in(address token, uint256 amount) private {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this))); // balanceOf
        if (!ok || ret.length < 32 || abi.decode(ret, (uint256)) < amount) revert BufferShort();
        (ok, ret) = token.call(abi.encodeWithSelector(0xa9059cbb, address(pool), amount)); // transfer
        if (!ok || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
    }

    function _shardInputs(uint256 id, Call storage c, Shard calldata s, uint256 k, bool last, bytes32 stateIn, uint256[4] memory x)
        private
        view
        returns (bytes32[] memory inputs)
    {
        inputs = new bytes32[](15 + 3 * SHARD);
        _pair(inputs, 0, registry.market(c.market));
        inputs[4] = bytes32(uint256(c.refPx));
        inputs[5] = bytes32(uint256(slipBps));
        inputs[6] = bytes32(uint256(c.netBuy ? 1 : 0));
        inputs[7] = bytes32(uint256(c.netAbs));
        inputs[8] = bytes32(x[0]);
        inputs[9] = bytes32(x[1]);
        bytes32[] storage list = _slots[id];
        for (uint256 j; j < SHARD; j++) {
            uint256 slot = k * SHARD + j;
            if (slot < list.length) inputs[10 + j] = list[slot];
            inputs[10 + SHARD + j] = s.fills[j];
            inputs[10 + 2 * SHARD + j] = s.residuals[j];
        }
        inputs[10 + 3 * SHARD] = stateIn;
        inputs[11 + 3 * SHARD] = s.stateOut;
        inputs[12 + 3 * SHARD] = bytes32(uint256(last ? 1 : 0));
        inputs[13 + 3 * SHARD] = bytes32(last ? x[2] : 0);
        inputs[14 + 3 * SHARD] = bytes32(last ? x[3] : 0);
    }

    function abandon(uint256 id) external {
        Call storage c = _call(id);
        if (c.pinnedAt == 0 || block.timestamp < c.pinnedAt + SETTLE_DEADLINE) revert TooEarly();
        if (c.settled) revert AlreadySettled();
        if (c.voided) revert Voided();
        _void(id, c);
    }

    /// @notice ReclaimProofV2: cancel before the call time, or take an order back from a voided call.
    function reclaim(uint256 id, uint256 slot, bytes32 orderNullifier, bytes32 refund, bytes calldata proof) external {
        Call storage c = _call(id);
        bool cancel = c.pinnedAt == 0 && !c.voided && block.timestamp < c.callTime;
        if (!cancel && !c.voided) revert NotCollecting();
        bytes32 commitment = _slots[id][slot];
        if (commitment == 0) revert BadCount();
        bytes32[] memory inputs = new bytes32[](7);
        _pair(inputs, 0, registry.market(c.market));
        inputs[4] = commitment;
        inputs[5] = orderNullifier;
        inputs[6] = refund;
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

    function setScheduler(address account, bool allowed_) external onlyOwner {
        scheduler[account] = allowed_;
    }

    function setSlip(uint16 bps) external onlyOwner {
        if (bps <= FEE_CAP_BPS || bps > 500) revert BadCall();
        slipBps = bps;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        owner = msg.sender;
        pendingOwner = address(0);
    }

    function _call(uint256 id) private view returns (Call storage c) {
        if (id >= _calls.length) revert BadCall();
        c = _calls[id];
    }

    /// asset, asset unit, quote, quote unit at inputs[at..at+3].
    function _pair(bytes32[] memory inputs, uint256 at, MarketRegistry.Market memory m) private view {
        (, uint88 qUnit,) = pool.quotes(m.quote);
        inputs[at] = bytes32(uint256(uint160(m.asset)));
        inputs[at + 1] = bytes32(uint256(m.unit));
        inputs[at + 2] = bytes32(uint256(uint160(m.quote)));
        inputs[at + 3] = bytes32(uint256(qUnit));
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
}

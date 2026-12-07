// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {HyperCore} from "./HyperCore.sol";
import {MarketRegistry} from "./MarketRegistry.sol";

/// @title CoreDesk (Luminary V2, HyperEVM)
/// @notice Owns the pool's HyperCore account (this contract's address) and is the only V2 contract that sends
/// CoreWriter actions. HyperCore actions are delayed and fail silently, so every leg is intent → keeper → read-back:
///   openIntent — a product's net leg as one IOC limit order (one open intent per HyperCore perp at a time). Products
///                (TicketDesk, SquareVault) are added by the owner; markets of different products on the same perp share
///                its position, so the desk hedges their net and the market's netCap bounds that shared position.
///   confirm    — the keeper reports the fill; the desk re-reads its HyperCore position and accepts only the exact
///                change since the intent opened. The keeper cannot report a fill that did not happen.
///   fail       — anyone, once the confirm delay has passed and the position has not moved: the order never filled.
///   reconcile  — a fill that lands after its intent ended (a late action) shows as drift between the position the desk
///                has confirmed and the one HyperCore reports; no intent opens on a drifting market until the keeper
///                records it.
/// Caps: per market, the registry's netCap on the position; overall, a notional cap and a leverage cap on the account.
/// The guardian's kill switch leaves only orders that reduce a position.
/// USDC moves only between the desk's own accounts and the pool's settlement buffer (the module): `toCore` (HyperEVM →
/// the desk's HyperCore spot balance), `toEvm` (back), `refill` (HyperEVM → the module's buffer), `moveMargin` (spot ↔
/// perp). The keeper runs them; none of them can send value anywhere else.
/// Each desk hedges on one perp dex, fixed at deployment: 0, HyperCore's main dex (BTC, ETH), or a builder dex (HIP-3;
/// 1 = xyz, the stock perps). A builder dex keeps its own margin, so caps and margin moves use that dex's account, and
/// its perps are read as 10,000 · dex + index but ordered as 100,000 + that (checked live on 999, 7 Dec 2026).
contract CoreDesk {
    enum Status {
        None,
        Open,
        Confirmed, // filled (in part or in full)
        Failed // nothing filled
    }

    struct Intent {
        uint64 callId;
        uint32 market; // MarketRegistry id
        uint32 perp; // HyperCore perp index
        uint8 szDecimals;
        Status status;
        int64 size; // micro-units, + buy / − sell
        uint64 limitPx; // micro-USD, on HyperCore's price grid
        int64 startSzi; // the position (raw) when the order was sent
        uint64 openedAt;
        int64 filled; // micro-units
        uint64 avgPx; // micro-USD, keeper-reported, never worse than the limit
    }

    uint16 public constant BPS = 10_000;
    uint16 public constant MAX_SLIPPAGE_BPS = 500;
    uint16 public constant MAX_LEVERAGE_X10 = 50; // 5x on the pooled account at most
    uint64 public constant MIN_CONFIRM_DELAY = 10 seconds;
    uint64 public constant MAX_CONFIRM_DELAY = 1 hours;

    MarketRegistry public immutable registry;
    address public immutable usdc; // the HyperEVM token linked to HyperCore's USDC
    uint64 public immutable usdcToken; // HyperCore's USDC token index
    uint32 public immutable dex; // the perp dex this desk hedges on: 0 main, else a builder dex (1 = xyz)
    /// HyperEVM USDC has 6 decimals, HyperCore's 8: one EVM unit is 100 Core wei.
    uint64 internal constant CORE_WEI_PER_UNIT = 100;

    address public owner;
    address public pendingOwner;
    address public guardian;
    mapping(address product => bool) public isPool; // the product contracts whose legs this desk sends
    address public keeper;
    bool public reduceOnly; // the kill switch
    uint16 public slippageBps = 30; // a limit price must sit within this of the oracle
    uint16 public maxLeverageX10 = 30; // 3x
    uint64 public confirmDelay = 30 seconds;
    uint256 public notionalCap; // micro-USD across all positions; 0 = nothing may open

    Intent[] internal _intents;
    mapping(uint32 perp => uint256) public openIntentOf; // intent id + 1; 0 = none
    mapping(uint32 perp => int64) public expectedSzi; // the position (raw) the desk has confirmed

    event IntentOpened(uint256 indexed id, uint64 indexed callId, uint32 indexed market, int256 size, uint256 limitPx);
    event IntentConfirmed(uint256 indexed id, int256 filled, uint256 avgPx);
    event IntentFailed(uint256 indexed id);
    event Reconciled(uint32 indexed market, int256 driftMicro);
    event MarginMoved(int256 usd);
    event MovedToCore(uint256 amount);
    event MovedToEvm(uint256 amount);
    event Refilled(uint256 amount);
    event ReduceOnlySet(bool on);
    event KeeperSet(address keeper);
    event PoolSet(address indexed product, bool allowed);
    event GuardianSet(address guardian);
    event LimitsSet(uint16 slippageBps, uint16 maxLeverageX10, uint64 confirmDelay, uint256 notionalCap);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotGuardian();
    error NotPendingOwner();
    error NotPool();
    error NotKeeper();
    error ZeroAddress();
    error BadMarket();
    error BadSize();
    error BadPrice();
    error BadLimits();
    error Busy(); // an intent is open on this market
    error Drift(); // the position moved without a confirmed intent: reconcile first
    error NoAccount(); // the desk's HyperCore account does not exist yet
    error OverCap();
    error TooEarly();
    error NotOpen();
    error Mismatch(); // the reported fill is not what the position shows
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyPool() {
        if (!isPool[msg.sender]) revert NotPool();
        _;
    }

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    constructor(address owner_, MarketRegistry registry_, address usdc_, uint64 usdcToken_, uint32 dex_) {
        if (owner_ == address(0) || address(registry_) == address(0) || usdc_ == address(0)) revert ZeroAddress();
        owner = owner_;
        registry = registry_;
        usdc = usdc_;
        usdcToken = usdcToken_;
        dex = dex_;
        emit OwnershipTransferred(address(0), owner_);
    }

    // --- legs ----------------------------------------------------------------

    /// @notice The pool's net leg for call `callId` on `market`: buy (size > 0) or sell `size` micro-units at no worse
    /// than `limitPx` micro-USD, immediate-or-cancel. `size` must be whole HyperCore lots.
    function openIntent(uint64 callId, uint32 market, int256 size, uint64 limitPx) external onlyPool returns (uint256 id) {
        if (!HyperCore.userExists(address(this))) revert NoAccount();
        (Intent memory t, bool reduces) = _plan(market, size, limitPx);
        if (openIntentOf[t.perp] != 0) revert Busy();
        t.callId = callId;
        id = _intents.length;
        _intents.push(t);
        openIntentOf[t.perp] = id + 1;
        uint256 abs = size < 0 ? uint256(-size) : uint256(size);
        HyperCore.limitOrder(HyperCore.perpAsset(t.perp), size > 0, t.limitPx * 100, uint64(abs * 100), reduceOnly || reduces, uint128(id + 1));
        emit IntentOpened(id, callId, market, size, t.limitPx);
    }

    /// The intent `size` on `market` would open, checked: a leveraged, listed, HyperCore-priced market; whole lots; no
    /// unexplained position; the kill switch; the price; the caps of a growing position.
    function _plan(uint32 market, int256 size, uint64 limitPx) private view returns (Intent memory t, bool reduces) {
        MarketRegistry.Market memory m = registry.market(market);
        bool leveraged = m.kind == MarketRegistry.Kind.Perp || m.kind == MarketRegistry.Kind.Ticket || m.kind == MarketRegistry.Kind.Square;
        if (!leveraged || !m.listed || m.refSource != MarketRegistry.RefSource.HyperCore || m.coreIndex / 10_000 != dex) revert BadMarket();

        t.market = market;
        t.perp = m.coreIndex;
        t.szDecimals = HyperCore.szDecimals(m.coreIndex);
        uint256 lot = HyperCore.lot(t.szDecimals);
        uint256 abs = size < 0 ? uint256(-size) : uint256(size);
        if (size == 0 || abs % lot != 0 || abs > uint256(uint64(type(int64).max))) revert BadSize();
        t.size = int64(size);

        t.startSzi = HyperCore.position(address(this), m.coreIndex).szi;
        if (t.startSzi != expectedSzi[m.coreIndex]) revert Drift();
        int256 pos = int256(t.startSzi) * int256(lot); // micro-units
        int256 next = pos + size;
        reduces = (pos > 0 && size < 0 && next >= 0) || (pos < 0 && size > 0 && next <= 0);
        if (reduceOnly && !reduces) revert OverCap();

        uint256 px = _checkPrice(m.coreIndex, t.szDecimals, size > 0, limitPx);
        if (!reduces) _checkCaps(m.netCap, next, abs, px);
        t.limitPx = uint64(px);
        t.status = Status.Open;
        t.openedAt = uint64(block.timestamp);
    }

    /// The limit on HyperCore's price grid (buys round down, sells up: never worse than asked), within slippage of the
    /// oracle.
    function _checkPrice(uint32 perp, uint8 szDec, bool isBuy, uint64 limitPx) private view returns (uint256 px) {
        (uint64 oracleRaw, bool ok) = HyperCore.oraclePx(perp);
        if (!ok || oracleRaw == 0) revert BadPrice();
        uint256 oracle = HyperCore.microUsd(oracleRaw, szDec);
        px = HyperCore.tick(limitPx, szDec, !isBuy);
        uint256 gap = px > oracle ? px - oracle : oracle - px;
        if (px == 0 || gap * BPS > oracle * slippageBps) revert BadPrice();
    }

    /// A growing position stays within the market's net cap, the desk's notional cap and its leverage cap.
    function _checkCaps(uint128 netCap, int256 next, uint256 abs, uint256 px) private view {
        uint256 after_ = next < 0 ? uint256(-next) : uint256(next);
        if (after_ > netCap) revert OverCap();
        HyperCore.MarginSummary memory s = HyperCore.marginSummaryOn(dex, address(this));
        uint256 notional = uint256(s.ntlPos) + abs * px / 1e6;
        if (notional > notionalCap || s.accountValue <= 0) revert OverCap();
        if (notional * 10 > uint256(int256(s.accountValue)) * maxLeverageX10) revert OverCap();
    }

    /// @notice The keeper's report of intent `id`: `filled` micro-units at an average `avgPx`. Accepted only when the
    /// desk's HyperCore position moved by exactly `filled` since the order was sent, in the order's direction and no
    /// more than its size, and `avgPx` is no worse than the limit. `filled` = 0 ends the intent as failed.
    function confirm(uint256 id, int256 filled, uint64 avgPx) external onlyKeeper {
        Intent storage t = _open(id);
        int256 moved = _moved(t);
        if (filled != moved) revert Mismatch();
        if (filled == 0) return _fail(id, t);
        if ((filled > 0) != (t.size > 0) || (filled > 0 ? filled > t.size : filled < t.size)) revert Mismatch();
        if (avgPx == 0 || (t.size > 0 ? avgPx > t.limitPx : avgPx < t.limitPx)) revert BadPrice();
        t.status = Status.Confirmed;
        t.filled = int64(filled);
        t.avgPx = avgPx;
        expectedSzi[t.perp] = HyperCore.position(address(this), t.perp).szi;
        openIntentOf[t.perp] = 0;
        emit IntentConfirmed(id, filled, avgPx);
    }

    /// @notice Anyone: end intent `id` as failed once the confirm delay has passed and the position has not moved.
    function fail(uint256 id) external {
        Intent storage t = _open(id);
        if (_moved(t) != 0) revert Mismatch();
        _fail(id, t);
    }

    /// @notice Keeper: accept a position change no intent explains (a late fill, a liquidation or an auto-deleverage)
    /// as the desk's position, so intents can open on `market` again. The drift is emitted for the accounts.
    function reconcile(uint32 market) external onlyKeeper {
        uint32 perp = registry.market(market).coreIndex;
        if (openIntentOf[perp] != 0) revert Busy();
        int64 szi = HyperCore.position(address(this), perp).szi;
        int256 drift = (int256(szi) - expectedSzi[perp]) * int256(HyperCore.lot(HyperCore.szDecimals(perp)));
        expectedSzi[perp] = szi;
        emit Reconciled(market, drift);
    }

    /// @notice Pool or keeper: move `usd` micro-USD from spot to this desk's perp dex margin (> 0) or back (< 0). Taking
    /// margin out must leave the account within the leverage cap.
    function moveMargin(int256 usd) external {
        if (!isPool[msg.sender] && msg.sender != keeper) revert NotKeeper();
        if (usd == 0) revert BadSize();
        uint256 amount = usd < 0 ? uint256(-usd) : uint256(usd);
        if (amount > type(uint64).max) revert BadSize();
        if (usd < 0) {
            HyperCore.MarginSummary memory s = HyperCore.marginSummaryOn(dex, address(this));
            int256 left = int256(s.accountValue) - int256(amount);
            if (left < 0 || uint256(s.ntlPos) * 10 > uint256(left) * maxLeverageX10) revert OverCap();
        }
        if (dex == 0) {
            HyperCore.usdClassTransfer(uint64(amount), usd > 0);
        } else {
            if (amount > type(uint64).max / CORE_WEI_PER_UNIT) revert BadSize();
            uint64 wei_ = uint64(amount) * CORE_WEI_PER_UNIT; // 6-decimal USD -> 8-decimal Core wei
            if (usd > 0) HyperCore.moveBetweenDexes(HyperCore.SPOT_DEX, dex, usdcToken, wei_);
            else HyperCore.moveBetweenDexes(dex, HyperCore.SPOT_DEX, usdcToken, wei_);
        }
        emit MarginMoved(usd);
    }

    /// @notice Keeper: move `amount` (6-decimal units) of the desk's HyperEVM USDC to its HyperCore spot balance (through
    /// Circle's CoreDepositWallet, the contract HyperCore links USDC to).
    function toCore(uint256 amount) external onlyKeeper {
        if (amount == 0) revert BadSize();
        HyperCore.bridgeIn(usdc, usdcToken, amount);
        emit MovedToCore(amount);
    }

    /// @notice Keeper: move `amount` (6-decimal units) of the desk's HyperCore spot USDC back to its HyperEVM address.
    /// It arrives a block later; spot USDC only (move perp margin to spot first).
    function toEvm(uint256 amount) external onlyKeeper {
        if (amount == 0 || amount > type(uint64).max / CORE_WEI_PER_UNIT) revert BadSize();
        HyperCore.sendAsset(HyperCore.systemAddress(usdcToken), usdcToken, uint64(amount) * CORE_WEI_PER_UNIT);
        emit MovedToEvm(amount);
    }

    /// @notice Keeper: pay `amount` of the desk's HyperEVM USDC into product `to`'s settlement buffer, which funds
    /// winning payouts.
    function refill(address to, uint256 amount) external onlyKeeper {
        if (!isPool[to]) revert NotPool();
        _transfer(to, amount);
        emit Refilled(amount);
    }

    function _transfer(address to, uint256 amount) private {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert BadSize();
        (bool ok, bytes memory ret) = usdc.call(abi.encodeWithSelector(0xa9059cbb, to, amount)); // transfer
        if (!ok || usdc.code.length == 0 || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
    }

    function _open(uint256 id) private view returns (Intent storage t) {
        if (id >= _intents.length) revert NotOpen();
        t = _intents[id];
        if (t.status != Status.Open) revert NotOpen();
        if (block.timestamp < t.openedAt + confirmDelay) revert TooEarly(); // the action may still be in flight
    }

    /// How far the position moved since intent `t` was sent, in micro-units.
    function _moved(Intent storage t) private view returns (int256) {
        int64 szi = HyperCore.position(address(this), t.perp).szi;
        return (int256(szi) - t.startSzi) * int256(HyperCore.lot(t.szDecimals));
    }

    function _fail(uint256 id, Intent storage t) private {
        t.status = Status.Failed;
        openIntentOf[t.perp] = 0;
        emit IntentFailed(id);
    }

    function intents(uint256 id) external view returns (Intent memory) {
        return _intents[id];
    }

    function intentCount() external view returns (uint256) {
        return _intents.length;
    }

    // --- roles and limits ----------------------------------------------------

    /// Owner (the timelock): allow or stop a product contract's legs.
    function setPool(address product, bool allowed) external onlyOwner {
        if (product == address(0)) revert ZeroAddress();
        isPool[product] = allowed;
        emit PoolSet(product, allowed);
    }

    function setKeeper(address keeper_) external onlyOwner {
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function setLimits(uint16 slippageBps_, uint16 maxLeverageX10_, uint64 confirmDelay_, uint256 notionalCap_) external onlyOwner {
        if (
            slippageBps_ == 0 || slippageBps_ > MAX_SLIPPAGE_BPS || maxLeverageX10_ < 10 || maxLeverageX10_ > MAX_LEVERAGE_X10
                || confirmDelay_ < MIN_CONFIRM_DELAY || confirmDelay_ > MAX_CONFIRM_DELAY
        ) revert BadLimits();
        slippageBps = slippageBps_;
        maxLeverageX10 = maxLeverageX10_;
        confirmDelay = confirmDelay_;
        notionalCap = notionalCap_;
        emit LimitsSet(slippageBps_, maxLeverageX10_, confirmDelay_, notionalCap_);
    }

    /// @notice Guardian (or owner): only orders that reduce a position from now on. Only the owner lifts it.
    function killSwitch() external {
        if (msg.sender != guardian && msg.sender != owner) revert NotGuardian();
        reduceOnly = true;
        emit ReduceOnlySet(true);
    }

    function lift() external onlyOwner {
        reduceOnly = false;
        emit ReduceOnlySet(false);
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
}

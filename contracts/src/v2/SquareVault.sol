// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {CoreDesk} from "./CoreDesk.sol";
import {HyperCore} from "./HyperCore.sol";
import {MarketRegistry} from "./MarketRegistry.sol";
import {RefReader} from "./RefReader.sol";
import {Reserve} from "./Reserve.sol";

/// Fixed-point (1e18) natural log and exponential on the narrow ranges SquareVault needs.
library SquareMath {
    int256 internal constant WAD = 1e18;

    /// ln(x) for x in [0.5, 2] (WAD), by 2·atanh((x − 1)/(x + 1)): seven odd terms, error below 1e-12 there.
    function lnWad(int256 x) internal pure returns (int256 r) {
        require(x >= WAD / 2 && x <= 2 * WAD, "ln range");
        int256 z = (x - WAD) * WAD / (x + WAD);
        int256 z2 = z * z / WAD;
        int256 term = z;
        for (int256 k = 1; k <= 13; k += 2) {
            r += term / k;
            term = term * z2 / WAD;
        }
        r *= 2;
    }

    /// e^y for |y| ≤ 1 (WAD): Taylor series to 14 terms, error below 1e-12 there.
    function expWad(int256 y) internal pure returns (int256 r) {
        require(y >= -WAD && y <= WAD, "exp range");
        int256 term = WAD;
        r = WAD;
        for (int256 k = 1; k <= 14; k++) {
            term = term * y / WAD / k;
            r += term;
        }
    }
}

/// @title SquareVault (Luminary V2, HyperEVM)
/// @notice Issuer and hedger of Square Notes: a note's value tracks the square of a HyperCore price. Clean-room design
/// (no Squeeth source). Per Square market:
///   index       px² / scale, in micro-USD (px is RefReader's reference; scale fixes the index at a chosen price).
///   normFactor  starts at 1 and moves with the premium the notes trade at: at each accrual
///               normFactor ·= (index / mark)^(dt / fundingPeriod), mark being the index-equivalent price of the last
///               call (clamped to 80–140% of the index, and never below index · (1 + minPremium); `dt` capped at
///               one period). Holders pay when the notes trade above the index, and are paid below it. The floor
///               exists because the hedge costs the vault about σ² a year plus the perp funding on twice the notes'
///               value (v2.md, Square simulation): without it a quiet market bleeds the Reserve.
///   value       units · index · normFactor · haircut (micro-USD per note unit of 1e6).
///   hedge       a long perp of notional 2 · Σ value (the price-delta of p²), re-targeted through CoreDesk when the
///               price has moved more than the hedge threshold since the last hedge, or by the keeper (every call).
///   oiCap       no mint may take Σ value above it.
///   haircut     ≤ 1: once the Reserve's Square balance is empty, the owner may cut redemptions to what the vault holds.
/// Mints, redemptions and the call mark come from the settler (the Square call module, set once).
contract SquareVault {
    struct Square {
        uint128 scale; // micro-USD: index = px² / scale
        uint64 fundingPeriod; // seconds
        uint128 oiCap; // micro-USD of Σ value
        uint128 normFactor; // WAD
        uint64 lastAccrual;
        uint128 mark; // index-equivalent price of the last call, micro-USD; 0 = none yet
        uint128 units; // outstanding, micro-units (1e6 = one note)
        uint64 lastHedgePx; // micro-USD
        int128 hedged; // asset micro-units the vault's confirmed intents hold
        uint256 pendingIntent; // CoreDesk intent id + 1; 0 = none
        uint128 haircut; // WAD; 1e18 = none
        uint16 minPremiumBps; // the mark never counts below index · (1 + this): holders pay at least this funding
    }

    uint256 internal constant WAD = 1e18;
    uint256 internal constant MICRO = 1e6;
    uint256 public constant MARK_MIN_BPS = 8000;
    uint256 public constant MARK_MAX_BPS = 14_000;
    uint256 public constant HEDGE_MOVE_BPS = 200; // 2%

    MarketRegistry public immutable registry;
    RefReader public immutable ref;
    CoreDesk public immutable desk;
    Reserve public immutable reserve;

    address public owner;
    address public pendingOwner;
    address public keeper; // hedge keeper
    address public settler; // the Square call module, set once
    mapping(uint32 market => Square) internal _squares;

    event SquareSet(uint32 indexed market, uint256 scale, uint256 fundingPeriod, uint256 oiCap);
    event Accrued(uint32 indexed market, uint256 index, uint256 mark, uint256 normFactor);
    event Minted(uint32 indexed market, uint256 units, uint256 value);
    event Redeemed(uint32 indexed market, uint256 units, uint256 value);
    event MarkRecorded(uint32 indexed market, uint256 mark);
    event Rehedged(uint32 indexed market, int256 target, int256 sent, uint256 intent);
    event HedgeSynced(uint32 indexed market, int256 hedged);
    event HaircutSet(uint32 indexed market, uint256 haircut);
    event KeeperSet(address keeper);
    event SettlerSet(address settler);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error NotKeeper();
    error NotSettler();
    error ZeroAddress();
    error AlreadySet();
    error BadSquare();
    error NoPrice();
    error OverCap();
    error Pending();
    error NotMoved();
    error ReserveNotEmpty();

    constructor(address owner_, MarketRegistry registry_, RefReader ref_, CoreDesk desk_, Reserve reserve_) {
        if (owner_ == address(0) || address(registry_) == address(0) || address(ref_) == address(0) || address(desk_) == address(0) || address(reserve_) == address(0)) {
            revert ZeroAddress();
        }
        owner = owner_;
        registry = registry_;
        ref = ref_;
        desk = desk_;
        reserve = reserve_;
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    // --- economics -----------------------------------------------------------

    /// The index now, micro-USD (and the reference it came from).
    function index(uint32 market) public view returns (uint256 idx, uint256 px) {
        bool ok;
        (px, ok) = ref.price(market);
        if (!ok) revert NoPrice();
        idx = px * px / _squares[market].scale;
    }

    /// @notice Move the normalization factor to now. Permissionless.
    function accrue(uint32 market) public {
        Square storage q = _square(market);
        (uint256 idx,) = index(market);
        q.normFactor = uint128(_normFactorAt(q, idx, block.timestamp));
        q.lastAccrual = uint64(block.timestamp);
        emit Accrued(market, idx, q.mark, q.normFactor);
    }

    function _normFactorAt(Square storage q, uint256 idx, uint256 time) private view returns (uint256) {
        if (q.mark == 0 || time <= q.lastAccrual) return q.normFactor;
        uint256 lo = idx * (q.minPremiumBps == 0 ? MARK_MIN_BPS : 10_000 + uint256(q.minPremiumBps)) / 10_000;
        uint256 hi = idx * MARK_MAX_BPS / 10_000;
        uint256 mark = q.mark < lo ? lo : q.mark > hi ? hi : q.mark;
        uint256 dt = time - q.lastAccrual;
        if (dt > q.fundingPeriod) dt = q.fundingPeriod;
        int256 lnRatio = SquareMath.lnWad(int256(idx * WAD / mark));
        int256 factor = SquareMath.expWad(lnRatio * int256(dt) / int256(uint256(q.fundingPeriod)));
        return q.normFactor * uint256(factor) / WAD;
    }

    /// Value of `units` (micro-units) now, micro-USD, after the haircut.
    function value(uint32 market, uint256 units) public view returns (uint256) {
        Square storage q = _square(market);
        (uint256 idx,) = index(market);
        uint256 nf = _normFactorAt(q, idx, block.timestamp);
        return units * idx / MICRO * nf / WAD * q.haircut / WAD;
    }

    /// The hedge the outstanding notes need: a long of 2 · Σ value / px, in asset micro-units.
    function hedgeTarget(uint32 market) public view returns (int256) {
        Square storage q = _square(market);
        (, uint256 px) = index(market);
        return int256(2 * value(market, q.units) * MICRO / px);
    }

    // --- settler (the Square call module) -----------------------------------

    function onMint(uint32 market, uint256 units) external returns (uint256 v) {
        if (msg.sender != settler) revert NotSettler();
        accrue(market);
        Square storage q = _squares[market];
        v = value(market, units);
        q.units += uint128(units);
        if (value(market, q.units) > q.oiCap) revert OverCap();
        emit Minted(market, units, v);
    }

    function onRedeem(uint32 market, uint256 units) external returns (uint256 v) {
        if (msg.sender != settler) revert NotSettler();
        accrue(market);
        Square storage q = _squares[market];
        v = value(market, units);
        q.units -= uint128(units);
        emit Redeemed(market, units, v);
    }

    /// The call's clearing price of one note, turned into an index-equivalent mark: price / normFactor.
    function recordMark(uint32 market, uint256 notePrice) external {
        if (msg.sender != settler) revert NotSettler();
        accrue(market);
        Square storage q = _squares[market];
        q.mark = uint128(notePrice * WAD / q.normFactor);
        emit MarkRecorded(market, q.mark);
    }

    // --- hedge ---------------------------------------------------------------

    /// @notice Send the hedge towards its target through CoreDesk, in whole lots, at no worse than `limitPx`. The keeper
    /// may at any time (every call); anyone once the price has moved HEDGE_MOVE_BPS since the last hedge.
    function rehedge(uint32 market, uint64 limitPx) external {
        Square storage q = _square(market);
        if (q.pendingIntent != 0) revert Pending();
        accrue(market);
        (, uint256 px) = index(market);
        if (msg.sender != keeper) {
            uint256 last = q.lastHedgePx;
            uint256 moved = px > last ? px - last : last - px;
            if (last != 0 && moved * 10_000 < last * HEDGE_MOVE_BPS) revert NotMoved();
        }
        int256 target = hedgeTarget(market);
        int256 diff = target - q.hedged;
        uint256 lot = HyperCore.lot(HyperCore.szDecimals(registry.market(market).coreIndex));
        int256 sent = diff / int256(lot) * int256(lot);
        q.lastHedgePx = uint64(px);
        if (sent != 0) q.pendingIntent = desk.openIntent(0, market, sent, limitPx) + 1;
        emit Rehedged(market, target, sent, q.pendingIntent);
    }

    /// @notice Count the pending hedge once CoreDesk has confirmed or failed it. Permissionless.
    function syncHedge(uint32 market) external {
        Square storage q = _square(market);
        if (q.pendingIntent == 0) revert Pending();
        CoreDesk.Intent memory t = desk.intents(q.pendingIntent - 1);
        if (t.status == CoreDesk.Status.Open) revert Pending();
        if (t.status == CoreDesk.Status.Confirmed) q.hedged += int128(t.filled);
        q.pendingIntent = 0;
        emit HedgeSynced(market, q.hedged);
    }

    // --- owner ---------------------------------------------------------------

    /// List Square market `market` (a Square-kind registry market) with its scale and funding period; the cap can change
    /// later, the scale and period cannot.
    function setSquare(uint32 market, uint128 scale, uint64 fundingPeriod, uint128 oiCap, uint16 minPremiumBps) external onlyOwner {
        if (minPremiumBps > MARK_MAX_BPS - 10_000) revert BadSquare();
        if (registry.market(market).kind != MarketRegistry.Kind.Square) revert BadSquare();
        Square storage q = _squares[market];
        if (q.scale == 0) {
            if (scale == 0 || fundingPeriod < 1 days || fundingPeriod > 365 days) revert BadSquare();
            q.scale = scale;
            q.fundingPeriod = fundingPeriod;
            q.normFactor = uint128(WAD);
            q.haircut = uint128(WAD);
            q.lastAccrual = uint64(block.timestamp);
        } else if (scale != q.scale || fundingPeriod != q.fundingPeriod) {
            revert BadSquare();
        }
        if (q.lastAccrual != block.timestamp) accrue(market); // a new floor applies from now on
        q.oiCap = oiCap;
        q.minPremiumBps = minPremiumBps;
        emit SquareSet(market, scale, fundingPeriod, oiCap);
    }

    /// Only once the Reserve's Square balance is empty: cut redemptions to `haircut` (WAD, at most 1). Lifting it back
    /// to 1 is always allowed.
    function setHaircut(uint32 market, uint128 haircut) external onlyOwner {
        Square storage q = _square(market);
        if (haircut == 0 || haircut > WAD) revert BadSquare();
        if (haircut != WAD && reserve.balanceOf(reserve.SQUARE()) != 0) revert ReserveNotEmpty();
        q.haircut = haircut;
        emit HaircutSet(market, haircut);
    }

    function setKeeper(address keeper_) external onlyOwner {
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    function setSettler(address settler_) external onlyOwner {
        if (settler != address(0)) revert AlreadySet();
        if (settler_ == address(0)) revert ZeroAddress();
        settler = settler_;
        emit SettlerSet(settler_);
    }

    function squares(uint32 market) external view returns (Square memory) {
        return _squares[market];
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

    function _square(uint32 market) private view returns (Square storage q) {
        q = _squares[market];
        if (q.scale == 0) revert BadSquare();
    }
}

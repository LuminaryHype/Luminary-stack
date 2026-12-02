// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title MarketRegistry (Luminary V2)
/// @notice What each V2 sealed call trades, where its reference price comes from, and its risk caps. PoolV2, RefReader
/// and CoreDesk read it. The owner (the Safe's 48-hour timelock) lists and changes markets with no redeploy; the
/// guardian can only halt a market at once. A market's kind and unit are fixed the first time it is set, so notes and
/// orders already written against it never change meaning.
contract MarketRegistry {
    enum Kind {
        Spot, // sealed spot call, settled in the pool
        Perp, // margin perpetual, net hedged on HyperCore
        Ticket, // capped-loss perp ticket (zero floor)
        Square, // Square Note: value tracks price squared, hedged with perps
        Outcome // HIP-4 outcome token, fully collateralised
    }

    enum RefSource {
        Chainlink, // an AggregatorV3-shaped feed on this chain (spot only)
        HyperCore // a HyperCore market read by RefReader through the read precompiles
    }

    struct Market {
        Kind kind;
        RefSource refSource;
        address asset; // the traded token (Spot, Outcome); zero for HyperCore-only kinds
        address quote; // the quote token (USDC)
        address feed; // RefSource.Chainlink: the feed; zero otherwise
        uint32 coreIndex; // RefSource.HyperCore: the HyperCore market index; zero otherwise
        uint88 unit; // token base units per micro-unit, fixed once set
        uint16 bandBps; // price band half-width around the pinned reference
        uint32 maxAge; // a reference older than this (seconds) voids the call
        uint32 callInterval; // seconds between calls
        uint16 maxLeverageX10; // leveraged kinds: 30 = 3.0x per position; zero for Spot and Outcome
        uint128 orderCap; // largest single order, micro-units (zero = no cap)
        uint128 callCap; // largest crossed size in one call, micro-units (zero = no cap)
        uint128 netCap; // largest pooled net exposure, micro-units (leveraged kinds; required)
        uint8 minParticipants; // distinct notes a call needs, or it rolls to the next call
        bool listed; // takes orders
    }

    uint16 public constant MAX_BAND_BPS = 2000; // 20%
    uint32 public constant MAX_STALENESS = 26 hours;
    uint32 public constant MIN_CALL_INTERVAL = 60;
    uint16 public constant MAX_LEVERAGE_X10 = 100; // 10x per position; the pooled account's own limit is CoreDesk's

    address public owner;
    address public pendingOwner;
    address public guardian;

    mapping(uint32 id => Market) internal _markets;
    uint32[] internal _ids;

    event MarketSet(uint32 indexed id, Kind kind, bool listed);
    event MarketHalted(uint32 indexed id);
    event GuardianSet(address guardian);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotGuardian();
    error NotPendingOwner();
    error ZeroAddress();
    error BadMarket(string reason);
    error UnknownMarket();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address owner_, address guardian_) {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        guardian = guardian_;
        emit OwnershipTransferred(address(0), owner_);
        emit GuardianSet(guardian_);
    }

    // --- markets -------------------------------------------------------------

    /// @notice List or change market `id`. Its kind and unit cannot change once set; every other field can.
    function setMarket(uint32 id, Market calldata m) external onlyOwner {
        _check(m);
        Market storage cur = _markets[id];
        if (cur.unit == 0) {
            _ids.push(id);
        } else {
            if (cur.kind != m.kind) revert BadMarket("kind is fixed");
            if (cur.unit != m.unit) revert BadMarket("unit is fixed");
        }
        _markets[id] = m;
        emit MarketSet(id, m.kind, m.listed);
    }

    /// @notice Guardian (or owner): stop `id` taking orders now. Its calls void, so every lock in them is reclaimable;
    /// only the owner lists it again (setMarket).
    function haltMarket(uint32 id) external {
        if (msg.sender != guardian && msg.sender != owner) revert NotGuardian();
        Market storage m = _markets[id];
        if (m.unit == 0) revert UnknownMarket();
        m.listed = false;
        emit MarketHalted(id);
    }

    function market(uint32 id) external view returns (Market memory m) {
        m = _markets[id];
        if (m.unit == 0) revert UnknownMarket();
    }

    function isListed(uint32 id) external view returns (bool) {
        return _markets[id].listed;
    }

    /// Every market id ever set, in listing order (halted ones included).
    function marketIds() external view returns (uint32[] memory) {
        return _ids;
    }

    function _check(Market calldata m) private pure {
        if (m.unit == 0) revert BadMarket("unit");
        if (m.quote == address(0)) revert BadMarket("quote");
        if (m.bandBps == 0 || m.bandBps > MAX_BAND_BPS) revert BadMarket("band");
        if (m.maxAge == 0 || m.maxAge > MAX_STALENESS) revert BadMarket("maxAge");
        if (m.callInterval < MIN_CALL_INTERVAL) revert BadMarket("callInterval");
        if (m.orderCap != 0 && m.callCap != 0 && m.orderCap > m.callCap) revert BadMarket("orderCap above callCap");

        if (m.refSource == RefSource.Chainlink) {
            if (m.feed == address(0) || m.coreIndex != 0) revert BadMarket("Chainlink reference needs a feed only");
        } else if (m.feed != address(0)) {
            revert BadMarket("HyperCore reference takes no feed");
        }

        bool leveraged = m.kind == Kind.Perp || m.kind == Kind.Ticket || m.kind == Kind.Square;
        if (leveraged) {
            // leveraged products price off HyperCore, never the slow Chainlink relay, and must cap pooled exposure
            if (m.refSource != RefSource.HyperCore) revert BadMarket("leveraged kinds price off HyperCore");
            if (m.asset != address(0)) revert BadMarket("leveraged kinds hold no asset token");
            if (m.maxLeverageX10 < 10 || m.maxLeverageX10 > MAX_LEVERAGE_X10) revert BadMarket("leverage");
            if (m.netCap == 0) revert BadMarket("netCap");
        } else {
            if (m.asset == address(0)) revert BadMarket("asset");
            if (m.maxLeverageX10 != 0) revert BadMarket("no leverage on this kind");
            if (m.kind == Kind.Outcome && m.refSource != RefSource.HyperCore) revert BadMarket("outcome markets price off HyperCore");
        }
    }

    // --- roles ---------------------------------------------------------------

    /// Who may halt a market without the owner's delay (zero = nobody but the owner).
    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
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

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {HyperCore} from "./HyperCore.sol";
import {MarketRegistry} from "./MarketRegistry.sol";

/// @title RefReader (Luminary V2, HyperEVM)
/// @notice The reference price of a HyperCore-priced call, read through the read precompiles at the pin. It replaces
/// the Chainlink relay for leveraged products.
///   price  — the market's HyperCore oracle price in micro-USD, ok only when the mark price agrees with it within
///            `maxDeviationBps` (a dislocated book or a bad oracle voids the call instead of pricing it).
///   pin    — stores (price, HyperCore block, EVM block) for the caller's call id, once. Pins live in the caller's own
///            namespace, so a pool's pins can only be written by that pool; nobody else can pre-pin or overwrite them.
/// Freshness: HyperEVM blocks are built by HyperCore, and a read returns the HyperCore state its EVM block was built on,
/// so a pin is never older than the block that writes it (the oracle itself updates about every 3 s).
contract RefReader {
    struct Pin {
        uint64 px; // micro-USD per asset token
        uint64 coreBlock;
        uint64 evmBlock;
    }

    uint16 public constant MAX_DEVIATION_BPS = 500;

    MarketRegistry public immutable registry;
    uint16 public immutable maxDeviationBps;

    mapping(address caller => mapping(uint256 callId => Pin)) internal _pins;

    event Pinned(address indexed caller, uint256 indexed callId, uint32 indexed market, uint256 px, uint256 coreBlock);

    error AlreadyPinned();
    error BadDeviation();

    constructor(MarketRegistry registry_, uint16 maxDeviationBps_) {
        if (maxDeviationBps_ == 0 || maxDeviationBps_ > MAX_DEVIATION_BPS) revert BadDeviation();
        registry = registry_;
        maxDeviationBps = maxDeviationBps_;
    }

    /// The reference of `marketId` now, in micro-USD; ok = false when the market does not price off HyperCore, a read
    /// fails, a price is zero, the mark strays from the oracle, or the price is too large to store. A Spot market's
    /// reference is its HyperCore spot pair's price (`coreIndex` is the pair's index).
    function price(uint32 marketId) public view returns (uint256 px, bool ok) {
        MarketRegistry.Market memory m = registry.market(marketId);
        if (m.refSource != MarketRegistry.RefSource.HyperCore) return (0, false);
        if (m.kind == MarketRegistry.Kind.Spot) return _spotPrice(m.coreIndex);
        (uint64 oracle, bool oracleOk) = HyperCore.oraclePx(m.coreIndex);
        (uint64 mark, bool markOk) = HyperCore.markPx(m.coreIndex);
        if (!oracleOk || !markOk || oracle == 0 || mark == 0) return (0, false);
        uint256 gap = oracle > mark ? oracle - mark : mark - oracle;
        if (gap * 10_000 > uint256(oracle) * maxDeviationBps) return (0, false);
        px = HyperCore.microUsd(oracle, HyperCore.szDecimals(m.coreIndex));
        ok = px <= type(uint64).max;
        if (!ok) px = 0;
    }

    function _spotPrice(uint32 spot) private view returns (uint256 px, bool ok) {
        (uint64 raw, bool read) = HyperCore.spotPx(spot);
        if (!read || raw == 0) return (0, false);
        px = HyperCore.spotMicroUsd(raw, HyperCore.tokenInfo(HyperCore.spotBase(spot)).szDecimals);
        ok = px != 0 && px <= type(uint64).max;
        if (!ok) px = 0;
    }

    /// @notice Pin the reference of `marketId` for the caller's `callId`, once. Returns ok = false (and pins nothing)
    /// when `price` is not ok: the caller voids the call.
    function pin(uint256 callId, uint32 marketId) external returns (uint256 px, bool ok) {
        if (_pins[msg.sender][callId].coreBlock != 0) revert AlreadyPinned();
        (px, ok) = price(marketId);
        if (!ok) return (0, false);
        uint64 coreBlock = HyperCore.l1Block();
        _pins[msg.sender][callId] = Pin(uint64(px), coreBlock, uint64(block.number));
        emit Pinned(msg.sender, callId, marketId, px, coreBlock);
    }

    function pinOf(address caller, uint256 callId) external view returns (Pin memory) {
        return _pins[caller][callId];
    }
}

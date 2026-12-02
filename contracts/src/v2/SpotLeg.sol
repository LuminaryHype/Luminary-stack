// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {HyperCore} from "./HyperCore.sol";
import {MarketRegistry} from "./MarketRegistry.sol";

/// @title SpotLeg (Luminary V2, HyperEVM)
/// @notice The HyperCore spot account behind the HyperEVM pool's spot calls (this contract's address). It sends each
/// call's net as one IOC spot order and works out what filled by reading its own spot balances back:
///   openIntent  — the desk only; one open intent per spot pair; whole lots; the limit on HyperCore's price grid.
///   settle      — anyone, once the confirm delay has passed: the base balance's change is the fill (net of HyperCore's
///                 fee when it is taken in the base), the USDC balance's change over it the average price, fee included,
///                 rounded against the pool. Nobody reports a fill; a dropped order settles as nothing filled.
/// No token moves while an intent is open (the read-back must see only the order). Tokens move only between this
/// account's HyperEVM and HyperCore balances and the desk's settlement buffer: `toCore`, `toEvm`, `refill`.
contract SpotLeg {
    enum Status {
        None,
        Open,
        Filled,
        Failed
    }

    struct Intent {
        uint32 market;
        uint32 spot;
        uint64 base; // HyperCore token index of the base
        uint8 baseWeiDec;
        bool isBuy;
        Status status;
        uint64 size; // asset micro-units
        uint64 limitPx; // micro-USD
        uint64 startBase; // wei
        uint64 startQuote; // USDC wei
        uint64 openedAt;
        uint64 filled; // asset micro-units
        uint64 avgPx; // micro-USD, fee included
    }

    /// An EVM token linked to a HyperCore token, and how their units relate.
    struct Link {
        uint64 index;
        uint8 evmDecimals;
        uint8 weiDecimals;
        bool set;
    }

    uint64 public constant USDC_TOKEN = 0;
    uint8 internal constant USDC_WEI = 8;
    uint64 public constant CONFIRM_DELAY = 30 seconds;

    MarketRegistry public immutable registry;
    address public owner;
    address public pendingOwner;
    address public keeper;
    address public desk; // SpotDeskH, set once
    uint16 public slippageBps = 30;
    mapping(address evmToken => Link) public links;
    mapping(uint32 spot => uint256) public openIntentOf; // id + 1
    uint256 public openCount;
    Intent[] internal _intents;

    event IntentOpened(uint256 indexed id, uint32 indexed market, bool isBuy, uint256 size, uint256 limitPx);
    event IntentSettled(uint256 indexed id, uint256 filled, uint256 avgPx);
    event MovedToCore(address indexed token, uint256 amount);
    event MovedToEvm(address indexed token, uint256 amount);
    event Refilled(address indexed token, uint256 amount);
    event LinkSet(address indexed token, uint64 index, uint8 evmDecimals, uint8 weiDecimals);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error NotKeeper();
    error NotDesk();
    error ZeroAddress();
    error AlreadySet();
    error BadMarket();
    error BadSize();
    error BadPrice();
    error Busy();
    error NotOpen();
    error TooEarly();
    error NoAccount();
    error NotLinked();
    error TransferFailed();

    constructor(address owner_, MarketRegistry registry_) {
        if (owner_ == address(0) || address(registry_) == address(0)) revert ZeroAddress();
        owner = owner_;
        registry = registry_;
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    modifier noOpenIntent() {
        if (openCount != 0) revert Busy();
        _;
    }

    /// @notice The desk's net for spot `market`: buy (size > 0) or sell `size` micro-units at no worse than `limitPx`.
    function openIntent(uint32 market, int256 size, uint64 limitPx) external returns (uint256 id) {
        if (msg.sender != desk) revert NotDesk();
        MarketRegistry.Market memory m = registry.market(market);
        if (m.kind != MarketRegistry.Kind.Spot || m.refSource != MarketRegistry.RefSource.HyperCore || !m.listed) revert BadMarket();
        if (openIntentOf[m.coreIndex] != 0) revert Busy();
        if (!HyperCore.userExists(address(this))) revert NoAccount();
        Intent memory t;
        t.market = market;
        t.spot = m.coreIndex;
        t.base = HyperCore.spotBase(m.coreIndex);
        HyperCore.TokenInfo memory info = HyperCore.tokenInfo(t.base);
        t.baseWeiDec = info.weiDecimals;
        uint256 abs = size < 0 ? uint256(-size) : uint256(size);
        if (size == 0 || abs % HyperCore.lot(info.szDecimals) != 0 || abs > type(uint64).max || info.weiDecimals < 6) revert BadSize();
        t.isBuy = size > 0;
        t.size = uint64(abs);
        t.limitPx = uint64(_checkPrice(m.coreIndex, info.szDecimals, t.isBuy, limitPx));
        t.startBase = HyperCore.spotBalance(address(this), t.base);
        t.startQuote = HyperCore.spotBalance(address(this), USDC_TOKEN);
        t.openedAt = uint64(block.timestamp);
        t.status = Status.Open;
        id = _intents.length;
        _intents.push(t);
        openIntentOf[t.spot] = id + 1;
        openCount++;
        HyperCore.limitOrder(HyperCore.SPOT_ASSET_OFFSET + t.spot, t.isBuy, t.limitPx * 100, uint64(abs * 100), false, uint128(id + 1));
        emit IntentOpened(id, market, t.isBuy, abs, t.limitPx);
    }

    /// The limit on the spot price grid (5 significant figures, 8 − szDecimals decimals), never worse than asked, within
    /// slippage of the spot price.
    function _checkPrice(uint32 spot, uint8 szDec, bool isBuy, uint64 limitPx) private view returns (uint256 px) {
        (uint64 raw, bool ok) = HyperCore.spotPx(spot);
        if (!ok || raw == 0) revert BadPrice();
        uint256 mid = HyperCore.spotMicroUsd(raw, szDec);
        px = HyperCore.tick(limitPx, szDec >= 2 ? szDec - 2 : 0, !isBuy);
        uint256 gap = px > mid ? px - mid : mid - px;
        if (px == 0 || gap * 10_000 > mid * slippageBps) revert BadPrice();
    }

    /// @notice Anyone, after the confirm delay: settle intent `id` from the balances' change.
    function settle(uint256 id) external {
        if (id >= _intents.length) revert NotOpen();
        Intent storage t = _intents[id];
        if (t.status != Status.Open) revert NotOpen();
        if (block.timestamp < t.openedAt + CONFIRM_DELAY) revert TooEarly();
        uint64 base = HyperCore.spotBalance(address(this), t.base);
        uint64 quote = HyperCore.spotBalance(address(this), USDC_TOKEN);
        uint256 perMicro = 10 ** (uint256(t.baseWeiDec) - 6);
        uint256 filled;
        uint256 avg;
        if (t.isBuy) {
            filled = base > t.startBase ? (base - t.startBase) / perMicro : 0;
            uint256 spent = t.startQuote > quote ? (t.startQuote - quote) / 100 : 0; // USDC wei → micro
            if (filled != 0) avg = (spent * 1e6 + filled - 1) / filled; // rounded up: buyers pay at least the cost
        } else {
            filled = t.startBase > base ? (t.startBase - base) / perMicro : 0;
            uint256 got = quote > t.startQuote ? (quote - t.startQuote) / 100 : 0;
            if (filled != 0) avg = got * 1e6 / filled; // rounded down
        }
        if (filled > t.size) filled = t.size; // never more than asked (a stray credit is the desk's, not the call's)
        t.filled = uint64(filled);
        t.avgPx = uint64(avg);
        t.status = filled == 0 ? Status.Failed : Status.Filled;
        openIntentOf[t.spot] = 0;
        openCount--;
        emit IntentSettled(id, filled, avg);
    }

    function intents(uint256 id) external view returns (Intent memory) {
        return _intents[id];
    }

    // --- tokens --------------------------------------------------------------

    /// @notice Keeper: move `amount` of `token` (HyperEVM units) to this account's HyperCore spot balance.
    function toCore(address token, uint256 amount) external onlyKeeper noOpenIntent {
        Link memory l = _link(token);
        if (amount == 0) revert BadSize();
        HyperCore.bridgeIn(token, l.index, amount); // the route HyperCore links the token to (USDC: its deposit wallet)
        emit MovedToCore(token, amount);
    }

    /// @notice Keeper: move `amount` of `token` (HyperEVM units) from HyperCore back to this account on HyperEVM.
    function toEvm(address token, uint256 amount) external onlyKeeper noOpenIntent {
        Link memory l = _link(token);
        uint256 wei_ = amount * 10 ** (uint256(l.weiDecimals) - l.evmDecimals);
        if (amount == 0 || wei_ > type(uint64).max) revert BadSize();
        HyperCore.sendAsset(HyperCore.systemAddress(l.index), l.index, uint64(wei_));
        emit MovedToEvm(token, amount);
    }

    /// @notice Keeper: pay `amount` of `token` into the desk's settlement buffer.
    function refill(address token, uint256 amount) external onlyKeeper {
        _transfer(token, desk, amount);
        emit Refilled(token, amount);
    }

    // --- owner ---------------------------------------------------------------

    function setDesk(address desk_) external onlyOwner {
        if (desk != address(0)) revert AlreadySet();
        if (desk_ == address(0)) revert ZeroAddress();
        desk = desk_;
    }

    function setKeeper(address keeper_) external onlyOwner {
        keeper = keeper_;
    }

    function setSlippage(uint16 bps) external onlyOwner {
        if (bps == 0 || bps > 500) revert BadPrice();
        slippageBps = bps;
    }

    /// Link an EVM token to its HyperCore token (HyperCore's token info says which: index, wei decimals, EVM contract).
    function setLink(address token, uint64 index, uint8 evmDecimals, uint8 weiDecimals) external onlyOwner {
        if (token == address(0) || weiDecimals < evmDecimals) revert BadSize();
        links[token] = Link(index, evmDecimals, weiDecimals, true);
        emit LinkSet(token, index, evmDecimals, weiDecimals);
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

    function _link(address token) private view returns (Link memory l) {
        l = links[token];
        if (!l.set) revert NotLinked();
    }

    function _transfer(address token, address to, uint256 amount) private {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert BadSize();
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount)); // transfer
        if (!ok || token.code.length == 0 || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
    }
}

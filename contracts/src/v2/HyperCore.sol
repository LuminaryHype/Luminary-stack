// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// The HyperEVM system contract that sends actions to HyperCore on behalf of the caller's own HyperCore account.
interface ICoreWriter {
    function sendRawAction(bytes calldata data) external;
}

/// @title HyperCore (Luminary V2)
/// @notice Every HyperEVM <-> HyperCore touch point of V2 in one place: the read precompiles and the CoreWriter actions.
/// Sources: Hyperliquid docs, "Interacting with HyperCore" (CoreWriter address, action encoding and table, IOC = 3,
/// 10^8 order scaling, price decimals) and live reads on HyperEVM 999 (2 Dec 2026): every address and return layout
/// below was checked against mainnet (contracts/test/v2/hypercore-live.check.ts re-runs that check).
/// Timing (docs): CoreWriter actions run after the EVM block that sent them, a few seconds later, and a rejected
/// action leaves no trace on the EVM side; reads return the HyperCore state the EVM block was built on. So a read in the
/// sending block never sees the action, and every action is confirmed later by reading its effect back.
/// Units: perp prices come as raw / 10^(6 − szDecimals) USD, perp sizes (szi) as raw / 10^szDecimals; account values
/// are 6-decimal USD. V2 works in micro-units and micro-USD: micro-USD = raw price · 10^szDecimals, micro-units =
/// szi · 10^(6 − szDecimals). Orders take price and size as 10^8 · the human value (= micro · 100).
library HyperCore {
    address internal constant CORE_WRITER = 0x3333333333333333333333333333333333333333;
    address internal constant POSITION = 0x0000000000000000000000000000000000000800; // (address user, uint16 perp)
    address internal constant MARK_PX = 0x0000000000000000000000000000000000000806; // (uint32 perp) -> uint64
    address internal constant ORACLE_PX = 0x0000000000000000000000000000000000000807; // (uint32 perp) -> uint64
    address internal constant L1_BLOCK = 0x0000000000000000000000000000000000000809; // () -> uint64
    address internal constant PERP_ASSET_INFO = 0x000000000000000000000000000000000000080a; // (uint32 perp)
    address internal constant MARGIN_SUMMARY = 0x000000000000000000000000000000000000080F; // (uint32 dex, address user)
    address internal constant CORE_USER_EXISTS = 0x0000000000000000000000000000000000000810; // (address user) -> bool
    address internal constant SPOT_BALANCE = 0x0000000000000000000000000000000000000801; // (address user, uint64 token)
    address internal constant SPOT_PX = 0x0000000000000000000000000000000000000808; // (uint32 spot) -> uint64
    address internal constant SPOT_INFO = 0x000000000000000000000000000000000000080b; // (uint32 spot)
    address internal constant TOKEN_INFO = 0x000000000000000000000000000000000000080C; // (uint64 token)
    uint32 internal constant SPOT_ASSET_OFFSET = 10_000; // a spot pair's order asset id: 10,000 + its index

    uint24 internal constant LIMIT_ORDER = 1;
    uint24 internal constant USD_CLASS_TRANSFER = 7;
    uint24 internal constant SEND_ASSET = 13;
    uint24 internal constant OUTCOME_OP = 17; // HIP-4: (uint8 op, uint32 question, uint32 outcome, uint64 wei)
    uint8 internal constant SPLIT_OUTCOME = 0;
    uint8 internal constant MERGE_OUTCOME = 1;
    uint32 internal constant SPOT_DEX = type(uint32).max;
    uint8 internal constant TIF_IOC = 3;
    /// A precompile given an invalid input consumes all the gas it is given: reads get this much, never the rest.
    uint256 internal constant READ_GAS = 100_000;

    struct Position {
        int64 szi; // signed size, raw (10^-szDecimals)
        uint64 entryNtl;
        int64 isolatedRawUsd;
        uint32 leverage;
        bool isIsolated;
    }

    struct PerpAssetInfo {
        string coin;
        uint32 marginTableId;
        uint8 szDecimals;
        uint8 maxLeverage;
        bool onlyIsolated;
    }

    struct MarginSummary {
        int64 accountValue; // 6-decimal USD
        uint64 marginUsed;
        uint64 ntlPos; // total position notional, 6-decimal USD
        int64 rawUsd;
    }

    struct SpotBalance {
        uint64 total; // the token's wei
        uint64 hold;
        uint64 entryNtl;
    }

    struct SpotInfo {
        string name;
        uint64[2] tokens; // base, quote
    }

    struct TokenInfo {
        string name;
        uint64[] spots;
        uint64 deployerTradingFeeShare;
        address deployer;
        address evmContract;
        uint8 szDecimals;
        uint8 weiDecimals;
        int8 evmExtraWeiDecimals;
    }

    error ReadFailed();
    error NotBridged(); // HyperCore links no HyperEVM contract to the token
    error BridgeFailed();

    function _read(address precompile, bytes memory input) private view returns (bool ok, bytes memory ret) {
        (ok, ret) = precompile.staticcall{gas: READ_GAS}(input);
        ok = ok && ret.length != 0;
    }

    function _must(address precompile, bytes memory input) private view returns (bytes memory ret) {
        bool ok;
        (ok, ret) = _read(precompile, input);
        if (!ok) revert ReadFailed();
    }

    function position(address user, uint32 perp) internal view returns (Position memory) {
        return abi.decode(_must(POSITION, abi.encode(user, uint16(perp))), (Position));
    }

    /// The oracle price, raw; ok = false when the read fails (an unknown market).
    function oraclePx(uint32 perp) internal view returns (uint64 px, bool ok) {
        bytes memory ret;
        (ok, ret) = _read(ORACLE_PX, abi.encode(perp));
        if (ok) px = abi.decode(ret, (uint64));
    }

    function markPx(uint32 perp) internal view returns (uint64 px, bool ok) {
        bytes memory ret;
        (ok, ret) = _read(MARK_PX, abi.encode(perp));
        if (ok) px = abi.decode(ret, (uint64));
    }

    function l1Block() internal view returns (uint64) {
        return abi.decode(_must(L1_BLOCK, ""), (uint64));
    }

    function szDecimals(uint32 perp) internal view returns (uint8) {
        return abi.decode(_must(PERP_ASSET_INFO, abi.encode(perp)), (PerpAssetInfo)).szDecimals;
    }

    function marginSummary(address user) internal view returns (MarginSummary memory) {
        return abi.decode(_must(MARGIN_SUMMARY, abi.encode(uint32(0), user)), (MarginSummary));
    }

    /// The account summary of `user` on perp dex `dex` (0 main; a builder dex keeps its own margin).
    function marginSummaryOn(uint32 dex, address user) internal view returns (MarginSummary memory) {
        return abi.decode(_must(MARGIN_SUMMARY, abi.encode(dex, user)), (MarginSummary));
    }

    function spotBalance(address user, uint64 token) internal view returns (uint64) {
        return abi.decode(_must(SPOT_BALANCE, abi.encode(user, token)), (SpotBalance)).total;
    }

    function spotPx(uint32 spot) internal view returns (uint64 px, bool ok) {
        bytes memory ret;
        (ok, ret) = _read(SPOT_PX, abi.encode(spot));
        if (ok) px = abi.decode(ret, (uint64));
    }

    function spotBase(uint32 spot) internal view returns (uint64) {
        return abi.decode(_must(SPOT_INFO, abi.encode(spot)), (SpotInfo)).tokens[0];
    }

    function tokenInfo(uint64 token) internal view returns (TokenInfo memory) {
        return abi.decode(_must(TOKEN_INFO, abi.encode(token)), (TokenInfo));
    }

    /// A raw spot price in micro-USD: raw / 10^(8 − szDecimals of the base) USD.
    function spotMicroUsd(uint64 raw, uint8 baseSzDec) internal pure returns (uint256) {
        return baseSzDec >= 2 ? uint256(raw) * 10 ** (baseSzDec - 2) : uint256(raw) / 10 ** (2 - baseSzDec);
    }

    function userExists(address user) internal view returns (bool) {
        (bool ok, bytes memory ret) = _read(CORE_USER_EXISTS, abi.encode(user));
        return ok && abi.decode(ret, (bool));
    }

    /// Version 1, the 3-byte big-endian action id, then the ABI-encoded fields.
    function send(uint24 action, bytes memory fields) internal {
        ICoreWriter(CORE_WRITER).sendRawAction(abi.encodePacked(uint8(1), action, fields));
    }

    /// An IOC limit order; price and size are 10^8 · the human value.
    function limitOrder(uint32 perp, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, uint128 cloid) internal {
        send(LIMIT_ORDER, abi.encode(perp, isBuy, limitPx, sz, reduceOnly, TIF_IOC, cloid));
    }

    /// Moves 6-decimal USD between the spot and perp balances of the sender's HyperCore account.
    function usdClassTransfer(uint64 ntl, bool toPerp) internal {
        send(USD_CLASS_TRANSFER, abi.encode(ntl, toPerp));
    }

    /// Sends `amount` (Core wei) of `token` from the sender's spot balance to `destination`; a token's system address
    /// as the destination moves it to the sender's address on HyperEVM.
    function sendAsset(address destination, uint64 token, uint64 amount) internal {
        send(SEND_ASSET, abi.encode(destination, address(0), SPOT_DEX, SPOT_DEX, token, amount));
    }

    /// Moves `amount` (Core wei) of `token` between the sender's own balances on two dexes: `SPOT_DEX`, 0 (the main perp
    /// dex) or a builder dex's index (HIP-3, e.g. 1 = xyz). Builder dexes keep their margin apart from the main one.
    function moveBetweenDexes(uint32 fromDex, uint32 toDex, uint64 token, uint64 amount) internal {
        send(SEND_ASSET, abi.encode(address(this), address(0), fromDex, toDex, token, amount));
    }

    /// The order asset of perp `perp` as the precompiles index it: a builder dex's perp is read as 10,000 · dex + index
    /// (checked live on 999, 7 Dec 2026: 10002 reads xyz:NVDA) but ordered as 100,000 + 10,000 · dex + index (docs).
    function perpAsset(uint32 perp) internal pure returns (uint32) {
        return perp < 10_000 ? perp : 100_000 + perp;
    }

    /// HIP-4 outcome operation (action 17): split `wei` of quote into as many YES and NO shares of `outcome`, or merge them
    /// back. Split and merge ignore `question` (it must be 0: payloads with non-zero unused fields are dropped); `wei`
    /// must be a multiple of the outcome's size step.
    function outcomeOp(uint8 op, uint32 outcome, uint64 wei_) internal {
        send(OUTCOME_OP, abi.encode(op, uint32(0), outcome, wei_));
    }

    /// A token's system address: 0x20, then the token index big-endian. A token HyperCore links to itself, sent to it,
    /// credits the sender on HyperCore; for USDC see `bridgeIn`.
    function systemAddress(uint64 token) internal pure returns (address) {
        return address(uint160((uint256(0x20) << 152) | token));
    }

    /// Moves `amount` of HyperEVM `token` (HyperCore token `index`) to the caller's HyperCore spot balance, by the route
    /// HyperCore links the token to (its `evmContract`): a token linked to itself goes to its system address; Circle's
    /// USDC is linked to its CoreDepositWallet instead (checked live on 999, 3 Dec 2026), whose `deposit(amount, spot)`
    /// credits the caller (USDC sent to the system address would not be credited). An unlinked token is refused.
    function bridgeIn(address token, uint64 index, uint256 amount) internal {
        address linked = tokenInfo(index).evmContract;
        if (linked == address(0)) revert NotBridged();
        if (linked == token) return _call(token, abi.encodeWithSelector(0xa9059cbb, systemAddress(index), amount)); // transfer
        _call(token, abi.encodeWithSelector(0x095ea7b3, linked, amount)); // approve the deposit contract for this amount
        _call(linked, abi.encodeWithSignature("deposit(uint256,uint32)", amount, SPOT_DEX));
    }

    /// A call that must succeed, to a contract, returning nothing or true.
    function _call(address to, bytes memory data) private {
        (bool ok, bytes memory ret) = to.call(data);
        if (!ok || to.code.length == 0 || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert BridgeFailed();
    }

    /// A raw perp price in micro-USD.
    function microUsd(uint64 raw, uint8 szDec) internal pure returns (uint256) {
        return uint256(raw) * 10 ** szDec;
    }

    /// One lot (10^-szDecimals of the asset) in micro-units.
    function lot(uint8 szDec) internal pure returns (uint256) {
        return 10 ** (6 - uint256(szDec));
    }

    /// `px` (micro-USD) on HyperCore's perp price grid: at most 5 significant figures and 6 − szDecimals decimals,
    /// rounded down (`up` = false) or up. A price off the grid is rejected by HyperCore.
    function tick(uint256 px, uint8 szDec, bool up) internal pure returns (uint256) {
        uint256 digits;
        for (uint256 x = px; x != 0; x /= 10) digits++;
        uint256 step = 10 ** uint256(szDec); // at most 6 − szDecimals decimals
        if (digits > 5 && 10 ** (digits - 5) > step) step = 10 ** (digits - 5); // at most 5 significant figures
        uint256 down = px / step * step;
        return up && down != px ? down + step : down;
    }
}

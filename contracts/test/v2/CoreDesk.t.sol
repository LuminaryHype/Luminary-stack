// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {CoreDesk} from "../../src/v2/CoreDesk.sol";
import {HyperCore} from "../../src/v2/HyperCore.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {RefReader} from "../../src/v2/RefReader.sol";
import {Token} from "./PoolV2.t.sol";

/// A read precompile: answers each input with the response the test set for it; an unknown input fails, as a real
/// precompile does on an invalid asset.
contract MockPrecompile {
    mapping(bytes32 => bytes) internal responses;

    function set(bytes calldata input, bytes calldata output) external {
        responses[keccak256(input)] = output;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        bytes memory out = responses[keccak256(input)];
        require(out.length != 0, "invalid input");
        return out;
    }
}

/// Circle's CoreDepositWallet as HyperCore links it to USDC: pulls the caller's USDC and credits the caller on HyperCore.
contract MockDepositWallet {
    address public immutable usdc;
    address public lastFrom;
    uint256 public lastAmount;
    uint32 public lastDex;

    constructor(address usdc_) {
        usdc = usdc_;
    }

    function deposit(uint256 amount, uint32 destinationDex) external {
        Token(usdc).transferFrom(msg.sender, address(this), amount);
        (lastFrom, lastAmount, lastDex) = (msg.sender, amount, destinationDex);
    }
}

/// CoreWriter: queues every action with its sender. Nothing happens on HyperCore until the test delivers it.
contract MockCoreWriter {
    struct Action {
        address sender;
        bytes data;
    }

    Action[] public actions;

    function sendRawAction(bytes calldata raw) external {
        actions.push(Action(msg.sender, raw));
    }

    function count() external view returns (uint256) {
        return actions.length;
    }

    function data(uint256 i) external view returns (bytes memory) {
        return actions[i].data;
    }
}

/// HyperCore as the desk sees it: positions, prices and the account, plus delivery of queued orders (a fill of any
/// fraction, a drop, or a late fill).
abstract contract HyperCoreSim is Test {
    MockCoreWriter writer;
    uint32 constant BTC = 0;
    uint8 constant BTC_SZ = 5;

    function _install() internal {
        address[11] memory reads = [
            HyperCore.POSITION,
            HyperCore.MARK_PX,
            HyperCore.ORACLE_PX,
            HyperCore.L1_BLOCK,
            HyperCore.PERP_ASSET_INFO,
            HyperCore.MARGIN_SUMMARY,
            HyperCore.CORE_USER_EXISTS,
            HyperCore.SPOT_BALANCE,
            HyperCore.SPOT_PX,
            HyperCore.SPOT_INFO,
            HyperCore.TOKEN_INFO
        ];
        bytes memory code = address(new MockPrecompile()).code;
        for (uint256 i; i < reads.length; i++) {
            vm.etch(reads[i], code);
        }
        vm.etch(HyperCore.CORE_WRITER, address(new MockCoreWriter()).code);
        writer = MockCoreWriter(HyperCore.CORE_WRITER);
        _set(HyperCore.L1_BLOCK, "", abi.encode(uint64(1_242_000_000)));
    }

    function _set(address precompile, bytes memory input, bytes memory output) internal {
        MockPrecompile(precompile).set(input, output);
    }

    function _prices(uint32 perp, uint64 oracle, uint64 mark) internal {
        _set(HyperCore.ORACLE_PX, abi.encode(perp), abi.encode(oracle));
        _set(HyperCore.MARK_PX, abi.encode(perp), abi.encode(mark));
    }

    function _asset(uint32 perp, uint8 szDec) internal {
        _set(HyperCore.PERP_ASSET_INFO, abi.encode(perp), abi.encode(HyperCore.PerpAssetInfo("BTC", 56, szDec, 40, false)));
    }

    function _position(address user, uint32 perp, int64 szi) internal {
        _set(HyperCore.POSITION, abi.encode(user, uint16(perp)), abi.encode(HyperCore.Position(szi, 0, 0, 20, false)));
    }

    function _szi(address user, uint32 perp) internal view returns (int64) {
        (bool ok, bytes memory ret) = HyperCore.POSITION.staticcall(abi.encode(user, uint16(perp)));
        if (!ok) return 0;
        return abi.decode(ret, (HyperCore.Position)).szi;
    }

    function _margin(address user, int64 accountValue, uint64 ntlPos) internal {
        _set(HyperCore.MARGIN_SUMMARY, abi.encode(uint32(0), user), abi.encode(HyperCore.MarginSummary(accountValue, 0, ntlPos, accountValue)));
    }

    function _exists(address user, bool yes) internal {
        _set(HyperCore.CORE_USER_EXISTS, abi.encode(user), abi.encode(yes));
    }

    /// Delivers queued order `i`, filling `fillPct` percent of it (0 = an IOC that found nothing).
    function _deliver(uint256 i, uint256 fillPct) internal {
        bytes memory d = writer.data(i);
        assertEq(uint8(d[0]), 1, "version");
        assertEq(uint24(uint8(d[1])) << 16 | uint24(uint8(d[2])) << 8 | uint24(uint8(d[3])), HyperCore.LIMIT_ORDER, "action");
        bytes memory fields = new bytes(d.length - 4);
        for (uint256 j; j < fields.length; j++) {
            fields[j] = d[j + 4];
        }
        (uint32 perp, bool isBuy,, uint64 sz,,,) = abi.decode(fields, (uint32, bool, uint64, uint64, bool, uint8, uint128));
        (address sender,) = writer.actions(i);
        uint256 lots = uint256(sz) / 100 / HyperCore.lot(BTC_SZ) * fillPct / 100; // 10^8 · human → lots
        int64 szi = _szi(sender, perp);
        _position(sender, perp, isBuy ? szi + int64(int256(lots)) : szi - int64(int256(lots)));
    }
}

contract RefReaderTest is HyperCoreSim {
    MarketRegistry registry;
    RefReader ref;
    uint32 constant PERP = 1;
    uint32 constant SPOT = 2;

    function setUp() public {
        _install();
        registry = new MarketRegistry(address(this), address(0));
        registry.setMarket(PERP, _perp());
        MarketRegistry.Market memory s;
        s.kind = MarketRegistry.Kind.Spot;
        s.asset = address(0xc9f9);
        s.quote = address(0x7e8);
        s.feed = address(0xfeed);
        s.unit = 1e12;
        s.bandBps = 500;
        s.maxAge = 1 hours;
        s.callInterval = 300;
        s.listed = true;
        registry.setMarket(SPOT, s);
        ref = new RefReader(registry, 100);
    }

    function _perp() internal pure returns (MarketRegistry.Market memory m) {
        m.kind = MarketRegistry.Kind.Perp;
        m.refSource = MarketRegistry.RefSource.HyperCore;
        m.quote = address(0x7e8);
        m.coreIndex = BTC;
        m.unit = 1;
        m.bandBps = 100;
        m.maxAge = 60;
        m.callInterval = 300;
        m.maxLeverageX10 = 30;
        m.netCap = 10e6;
        m.listed = true;
    }

    /// The exact bytes HyperEVM 999 returned on 2 Dec 2026 for BTC (perp 0): oracle, mark and perp asset info.
    function test_reads_the_live_mainnet_layouts() public {
        _set(HyperCore.ORACLE_PX, abi.encode(uint32(0)), hex"000000000000000000000000000000000000000000000000000000000009322f");
        _set(HyperCore.MARK_PX, abi.encode(uint32(0)), hex"0000000000000000000000000000000000000000000000000000000000093120");
        _set(
            HyperCore.PERP_ASSET_INFO,
            abi.encode(uint32(0)),
            hex"0000000000000000000000000000000000000000000000000000000000000020"
            hex"00000000000000000000000000000000000000000000000000000000000000a0"
            hex"0000000000000000000000000000000000000000000000000000000000000038"
            hex"0000000000000000000000000000000000000000000000000000000000000005"
            hex"0000000000000000000000000000000000000000000000000000000000000028"
            hex"0000000000000000000000000000000000000000000000000000000000000000"
            hex"0000000000000000000000000000000000000000000000000000000000000003"
            hex"4254430000000000000000000000000000000000000000000000000000000000"
        );
        (uint256 px, bool ok) = ref.price(PERP);
        assertTrue(ok);
        assertEq(px, 60_267_100_000); // 602671 / 10^(6-5) USD = $60,267.1
    }

    function test_the_mark_must_agree_with_the_oracle() public {
        _asset(BTC, BTC_SZ);
        _prices(BTC, 600_000, 606_000); // 1.00% apart: at the bound
        (, bool ok) = ref.price(PERP);
        assertTrue(ok);
        _prices(BTC, 600_000, 606_001);
        (, ok) = ref.price(PERP);
        assertFalse(ok);
        _prices(BTC, 0, 0);
        (, ok) = ref.price(PERP);
        assertFalse(ok);
    }

    function test_only_hypercore_markets_with_readable_prices() public view {
        (, bool ok) = ref.price(SPOT); // a Chainlink market
        assertFalse(ok);
        (, ok) = ref.price(PERP); // no response set: the precompile fails, the price is not ok
        assertFalse(ok);
    }

    function test_pins_are_per_caller_and_once() public {
        _asset(BTC, BTC_SZ);
        _prices(BTC, 600_000, 600_000);
        address pool = makeAddr("pool");
        vm.prank(pool);
        (uint256 px, bool ok) = ref.pin(7, PERP);
        assertTrue(ok);
        assertEq(px, 60_000e6);
        RefReader.Pin memory p = ref.pinOf(pool, 7);
        assertEq(p.px, 60_000e6);
        assertEq(p.coreBlock, 1_242_000_000);
        assertEq(p.evmBlock, block.number);

        vm.prank(pool);
        vm.expectRevert(RefReader.AlreadyPinned.selector);
        ref.pin(7, PERP);
        ref.pin(7, PERP); // another caller's call 7 is its own
        assertEq(ref.pinOf(pool, 7).px, 60_000e6);
    }

    function test_a_failed_read_pins_nothing() public {
        address pool = makeAddr("pool");
        vm.prank(pool);
        (, bool ok) = ref.pin(7, PERP);
        assertFalse(ok);
        assertEq(ref.pinOf(pool, 7).coreBlock, 0);
    }

    function test_price_grid() public pure {
        assertEq(HyperCore.tick(60_267_100_000, 5, false), 60_267_000_000); // $60,267.1 → 5 significant figures
        assertEq(HyperCore.tick(60_267_100_000, 5, true), 60_268_000_000);
        assertEq(HyperCore.tick(3_000_550_000, 4, false), 3_000_500_000); // ETH $3,000.55 → $3,000.5
        assertEq(HyperCore.tick(123_456, 0, false), 123_450); // $0.123456 → $0.12345
        assertEq(HyperCore.tick(1_234_500, 2, false), 1_234_500); // already on the grid
        assertEq(HyperCore.tick(1_234_500, 2, true), 1_234_500);
    }
}

contract CoreDeskTest is HyperCoreSim {
    MarketRegistry registry;
    CoreDesk desk;
    address owner = makeAddr("timelock");
    address guardian = makeAddr("safe");
    address pool = makeAddr("pool");
    address keeper = makeAddr("keeper");
    uint32 constant PERP = 1;
    uint256 constant LOT = 10; // BTC: 10^-5 BTC = 10 micro-units
    uint64 constant PX = 60_000e6; // $60,000 in micro-USD
    Token usdc;

    function setUp() public {
        _install();
        registry = new MarketRegistry(owner, guardian);
        MarketRegistry.Market memory m;
        m.kind = MarketRegistry.Kind.Perp;
        m.refSource = MarketRegistry.RefSource.HyperCore;
        m.quote = address(0x7e8);
        m.coreIndex = BTC;
        m.unit = 1;
        m.bandBps = 100;
        m.maxAge = 60;
        m.callInterval = 300;
        m.maxLeverageX10 = 30;
        m.netCap = 10e6; // 10 BTC
        m.listed = true;
        vm.prank(owner);
        registry.setMarket(PERP, m);

        usdc = new Token();
        desk = new CoreDesk(owner, registry, address(usdc), 0, 0);
        vm.startPrank(owner);
        desk.setPool(pool, true);
        desk.setKeeper(keeper);
        desk.setGuardian(guardian);
        desk.setLimits(30, 30, 30 seconds, 1_000_000e6); // 30 bps, 3x, 30 s, $1M
        vm.stopPrank();

        _asset(BTC, BTC_SZ);
        _prices(BTC, 600_000, 600_000); // $60,000
        _exists(address(desk), true);
        _position(address(desk), BTC, 0);
        _margin(address(desk), 200_000e6, 0); // $200k, flat
    }

    function _open(int256 size) internal returns (uint256 id) {
        vm.prank(pool);
        id = desk.openIntent(9, PERP, size, PX);
    }

    function test_open_sends_one_ioc_order_exactly_encoded() public {
        uint256 id = _open(1e6); // buy 1 BTC
        assertEq(writer.count(), 1);
        (address sender,) = writer.actions(0);
        assertEq(sender, address(desk), "the desk's own HyperCore account");
        bytes memory want = abi.encodePacked(
            uint8(1), uint24(1), abi.encode(BTC, true, uint64(PX) * 100, uint64(1e6) * 100, false, uint8(3), uint128(id + 1))
        );
        assertEq(writer.data(0), want);
        CoreDesk.Intent memory t = desk.intents(id);
        assertEq(uint8(t.status), uint8(CoreDesk.Status.Open));
        assertEq(t.size, 1e6);
        assertEq(t.limitPx, PX);
        assertEq(desk.openIntentOf(BTC), id + 1);
    }

    function test_a_delivered_fill_is_confirmed_exactly() public {
        uint256 id = _open(1e6);
        _deliver(0, 100);

        vm.prank(keeper);
        vm.expectRevert(CoreDesk.TooEarly.selector); // the action may still be in flight
        desk.confirm(id, 1e6, PX);

        vm.warp(block.timestamp + 30);
        vm.startPrank(keeper);
        vm.expectRevert(CoreDesk.Mismatch.selector); // more than the position shows
        desk.confirm(id, 2e6, PX);
        vm.expectRevert(CoreDesk.Mismatch.selector); // less
        desk.confirm(id, 5e5, PX);
        vm.expectRevert(CoreDesk.BadPrice.selector); // a buy above its limit
        desk.confirm(id, 1e6, PX + 1);
        desk.confirm(id, 1e6, PX - 5e6);
        vm.stopPrank();

        CoreDesk.Intent memory t = desk.intents(id);
        assertEq(uint8(t.status), uint8(CoreDesk.Status.Confirmed));
        assertEq(t.filled, 1e6);
        assertEq(desk.expectedSzi(BTC), 100_000);
        assertEq(desk.openIntentOf(BTC), 0);
    }

    function test_only_the_keeper_confirms() public {
        uint256 id = _open(1e6);
        _deliver(0, 100);
        vm.warp(block.timestamp + 30);
        vm.expectRevert(CoreDesk.NotKeeper.selector);
        desk.confirm(id, 1e6, PX);
    }

    function test_a_partial_fill() public {
        uint256 id = _open(-2e6); // sell 2 BTC
        _deliver(0, 40);
        vm.warp(block.timestamp + 30);
        vm.prank(keeper);
        desk.confirm(id, -8e5, PX + 1e6); // a sell at or above its limit
        assertEq(desk.intents(id).filled, -8e5);
        assertEq(desk.expectedSzi(BTC), -80_000);
    }

    function test_a_dropped_action_fails_and_cannot_be_reported_as_a_fill() public {
        uint256 id = _open(1e6); // never delivered
        vm.expectRevert(CoreDesk.TooEarly.selector);
        desk.fail(id);
        vm.warp(block.timestamp + 30);
        vm.prank(keeper);
        vm.expectRevert(CoreDesk.Mismatch.selector);
        desk.confirm(id, 1e6, PX);
        desk.fail(id); // anyone
        assertEq(uint8(desk.intents(id).status), uint8(CoreDesk.Status.Failed));
        assertEq(desk.openIntentOf(BTC), 0);
        _open(1e6); // the market is free again
    }

    function test_an_ioc_that_found_nothing_confirms_as_failed() public {
        uint256 id = _open(1e6);
        _deliver(0, 0);
        vm.warp(block.timestamp + 30);
        vm.prank(keeper);
        desk.confirm(id, 0, 0);
        assertEq(uint8(desk.intents(id).status), uint8(CoreDesk.Status.Failed));
    }

    function test_a_filled_intent_cannot_be_failed() public {
        uint256 id = _open(1e6);
        _deliver(0, 100);
        vm.warp(block.timestamp + 30);
        vm.expectRevert(CoreDesk.Mismatch.selector);
        desk.fail(id);
    }

    function test_a_late_fill_blocks_the_market_until_reconciled() public {
        uint256 id = _open(1e6);
        vm.warp(block.timestamp + 30);
        desk.fail(id);
        _deliver(0, 100); // the action lands after its intent ended

        vm.prank(pool);
        vm.expectRevert(CoreDesk.Drift.selector);
        desk.openIntent(10, PERP, 1e6, PX);

        vm.expectRevert(CoreDesk.NotKeeper.selector);
        desk.reconcile(PERP);
        vm.expectEmit(address(desk));
        emit CoreDesk.Reconciled(PERP, 1e6);
        vm.prank(keeper);
        desk.reconcile(PERP);
        assertEq(desk.expectedSzi(BTC), 100_000);
        _open(-1e6); // trading resumes from the reconciled position
    }

    function test_one_open_intent_per_market() public {
        _open(1e6);
        vm.prank(pool);
        vm.expectRevert(CoreDesk.Busy.selector);
        desk.openIntent(10, PERP, 1e6, PX);
    }

    function test_size_and_price_rules() public {
        vm.startPrank(pool);
        vm.expectRevert(CoreDesk.BadSize.selector);
        desk.openIntent(9, PERP, 0, PX);
        vm.expectRevert(CoreDesk.BadSize.selector); // not whole lots
        desk.openIntent(9, PERP, int256(LOT) + 1, PX);
        vm.expectRevert(CoreDesk.BadPrice.selector); // 31 bps from the oracle
        desk.openIntent(9, PERP, 1e6, PX + PX * 31 / 10_000);
        vm.stopPrank();

        vm.prank(makeAddr("anyone"));
        vm.expectRevert(CoreDesk.NotPool.selector);
        desk.openIntent(9, PERP, 1e6, PX);
    }

    function test_caps_on_growing_positions() public {
        vm.startPrank(pool);
        vm.expectRevert(CoreDesk.OverCap.selector); // 11 BTC > the market's 10 BTC net cap
        desk.openIntent(9, PERP, 11e6, PX);
        vm.stopPrank();

        _margin(address(desk), 100_000e6, 0); // $100k at 3x: $300k of notional, 5 BTC
        vm.prank(pool);
        vm.expectRevert(CoreDesk.OverCap.selector);
        desk.openIntent(9, PERP, 6e6, PX);
        vm.prank(pool);
        desk.openIntent(9, PERP, 5e6, PX);

        vm.prank(owner);
        desk.setLimits(30, 30, 30 seconds, 50_000e6); // a $50k notional cap
        vm.warp(block.timestamp + 30);
        desk.fail(0);
        vm.prank(pool);
        vm.expectRevert(CoreDesk.OverCap.selector);
        desk.openIntent(9, PERP, 1e6, PX);
    }

    function test_the_kill_switch_only_lets_positions_shrink() public {
        _position(address(desk), BTC, 200_000); // long 2 BTC, confirmed
        vm.prank(keeper);
        desk.reconcile(PERP);
        vm.prank(guardian);
        desk.killSwitch();

        vm.prank(pool);
        vm.expectRevert(CoreDesk.OverCap.selector);
        desk.openIntent(9, PERP, 1e6, PX); // grows
        vm.prank(pool);
        vm.expectRevert(CoreDesk.OverCap.selector);
        desk.openIntent(9, PERP, -3e6, PX); // flips short
        vm.prank(pool);
        desk.openIntent(9, PERP, -2e6, PX); // closes

        (,,,, bool reduceOnly,,) = _order(0);
        assertTrue(reduceOnly, "sent reduce-only");
        vm.prank(guardian);
        vm.expectRevert(CoreDesk.NotOwner.selector);
        desk.lift();
    }

    function _order(uint256 i) internal view returns (uint32, bool, uint64, uint64, bool, uint8, uint128) {
        bytes memory d = writer.data(i);
        bytes memory fields = new bytes(d.length - 4);
        for (uint256 j; j < fields.length; j++) {
            fields[j] = d[j + 4];
        }
        return abi.decode(fields, (uint32, bool, uint64, uint64, bool, uint8, uint128));
    }

    function test_the_account_must_exist_on_hypercore() public {
        _exists(address(desk), false);
        vm.prank(pool);
        vm.expectRevert(CoreDesk.NoAccount.selector);
        desk.openIntent(9, PERP, 1e6, PX);
    }

    function test_only_leveraged_hypercore_markets() public {
        MarketRegistry.Market memory s;
        s.kind = MarketRegistry.Kind.Spot;
        s.asset = address(0xc9f9);
        s.quote = address(0x7e8);
        s.feed = address(0xfeed);
        s.unit = 1e12;
        s.bandBps = 500;
        s.maxAge = 1 hours;
        s.callInterval = 300;
        s.listed = true;
        vm.prank(owner);
        registry.setMarket(2, s);
        vm.prank(pool);
        vm.expectRevert(CoreDesk.BadMarket.selector);
        desk.openIntent(9, 2, 1e6, PX);

        vm.prank(guardian);
        registry.haltMarket(PERP);
        vm.prank(pool);
        vm.expectRevert(CoreDesk.BadMarket.selector);
        desk.openIntent(9, PERP, 1e6, PX);
    }

    function test_margin_moves_and_withdrawals_respect_leverage() public {
        vm.prank(pool);
        desk.moveMargin(50_000e6);
        assertEq(writer.data(0), abi.encodePacked(uint8(1), uint24(7), abi.encode(uint64(50_000e6), true)));

        _margin(address(desk), 200_000e6, 540_000e6); // $540k of positions on $200k: $180k is the 3x floor
        vm.prank(pool);
        vm.expectRevert(CoreDesk.OverCap.selector);
        desk.moveMargin(-20_001e6);
        vm.prank(pool);
        desk.moveMargin(-20_000e6);
        assertEq(writer.data(1), abi.encodePacked(uint8(1), uint24(7), abi.encode(uint64(20_000e6), false)));

        vm.expectRevert(CoreDesk.NotKeeper.selector);
        desk.moveMargin(1);
        vm.prank(keeper);
        desk.moveMargin(1); // the keeper may top up margin too
    }

    function _linkUsdc(address evmContract) internal {
        _set(HyperCore.TOKEN_INFO, abi.encode(uint64(0)), abi.encode(HyperCore.TokenInfo("USDC", new uint64[](0), 0, address(0), evmContract, 8, 8, -2)));
    }

    function test_usdc_moves_only_between_the_desks_own_accounts() public {
        usdc.mint(address(desk), 1_000e6);
        address system = 0x2000000000000000000000000000000000000000; // HyperCore token 0 (USDC)
        MockDepositWallet wallet = new MockDepositWallet(address(usdc));
        _linkUsdc(address(wallet)); // as on mainnet: HyperCore links USDC to Circle's CoreDepositWallet

        vm.startPrank(keeper);
        desk.toCore(600e6);
        assertEq(usdc.balanceOf(address(wallet)), 600e6, "through the deposit wallet, not the system address");
        assertEq(usdc.balanceOf(system), 0);
        assertEq(wallet.lastFrom(), address(desk), "credits the desk on HyperCore");
        assertEq(wallet.lastAmount(), 600e6);
        assertEq(wallet.lastDex(), type(uint32).max, "to its spot balance");
        assertEq(usdc.allowance(address(desk), address(wallet)), 0, "no allowance left behind");
        desk.toEvm(250e6);
        assertEq(
            writer.data(0),
            abi.encodePacked(uint8(1), uint24(13), abi.encode(system, address(0), type(uint32).max, type(uint32).max, uint64(0), uint64(250e6) * 100)),
            "send asset: HyperCore spot -> the desk on HyperEVM, in 8-decimal wei"
        );
        desk.refill(pool, 400e6);
        vm.stopPrank();
        assertEq(usdc.balanceOf(pool), 400e6, "the module's settlement buffer");
        assertEq(usdc.balanceOf(address(desk)), 0);

        vm.expectRevert(CoreDesk.NotKeeper.selector);
        desk.toCore(1);
        vm.expectRevert(CoreDesk.NotKeeper.selector);
        desk.refill(pool, 1);
        vm.prank(keeper);
        vm.expectRevert(CoreDesk.NotPool.selector); // only into a product's buffer
        desk.refill(keeper, 1);
    }

    function test_to_core_follows_the_link_hypercore_reports() public {
        usdc.mint(address(desk), 10e6);
        address system = 0x2000000000000000000000000000000000000000;
        vm.startPrank(keeper);

        _linkUsdc(address(usdc)); // a token HyperCore links to itself goes to its system address
        desk.toCore(4e6);
        assertEq(usdc.balanceOf(system), 4e6);

        _linkUsdc(address(0)); // linked to nothing: refused, nothing moves
        vm.expectRevert(HyperCore.NotBridged.selector);
        desk.toCore(1e6);

        _linkUsdc(address(0xdead)); // a linked contract with no code: refused
        vm.expectRevert(HyperCore.BridgeFailed.selector);
        desk.toCore(1e6);

        vm.expectRevert(CoreDesk.BadSize.selector);
        desk.toCore(0);
        vm.stopPrank();
        assertEq(usdc.balanceOf(address(desk)), 6e6, "only the system-address move left the desk");
    }

    function test_limits_and_roles() public {
        vm.startPrank(owner);
        vm.expectRevert(CoreDesk.BadLimits.selector);
        desk.setLimits(501, 30, 30 seconds, 1);
        vm.expectRevert(CoreDesk.BadLimits.selector);
        desk.setLimits(30, 51, 30 seconds, 1);
        vm.expectRevert(CoreDesk.BadLimits.selector);
        desk.setLimits(30, 30, 9 seconds, 1);
        vm.expectRevert(CoreDesk.ZeroAddress.selector);
        desk.setPool(address(0), true);
        vm.stopPrank();
        vm.prank(guardian);
        vm.expectRevert(CoreDesk.NotOwner.selector);
        desk.setKeeper(guardian);
    }
}

/// A desk on a builder dex (HIP-3 xyz, dex 1: the stock perps): reads by 10,000 · dex + index, orders by 100,000 + that,
/// caps on that dex's account, margin moved between spot and that dex, and no market of another dex.
contract CoreDeskStockTest is HyperCoreSim {
    MarketRegistry registry;
    CoreDesk desk;
    address owner = makeAddr("timelock");
    address pool = makeAddr("pool");
    address keeper = makeAddr("keeper");
    uint32 constant NVDA_MARKET = 203;
    uint32 constant BTC_MARKET = 201;
    uint32 constant NVDA = 10_002; // xyz:NVDA as the precompiles read it
    uint64 constant PX = 140e6; // $140

    function _list(uint32 id, uint32 coreIndex) internal {
        MarketRegistry.Market memory m;
        m.kind = MarketRegistry.Kind.Ticket;
        m.refSource = MarketRegistry.RefSource.HyperCore;
        m.quote = address(0x7e8);
        m.coreIndex = coreIndex;
        m.unit = 1;
        m.bandBps = 100;
        m.maxAge = 60;
        m.callInterval = 900;
        m.maxLeverageX10 = 20;
        m.netCap = 10e6; // 10 shares
        m.listed = true;
        vm.prank(owner);
        registry.setMarket(id, m);
    }

    function setUp() public {
        _install();
        registry = new MarketRegistry(owner, owner);
        _list(NVDA_MARKET, NVDA);
        _list(BTC_MARKET, BTC);
        desk = new CoreDesk(owner, registry, address(new Token()), 0, 1);
        vm.startPrank(owner);
        desk.setPool(pool, true);
        desk.setKeeper(keeper);
        desk.setLimits(30, 30, 30 seconds, 1_000e6); // $1,000
        vm.stopPrank();
        _set(HyperCore.PERP_ASSET_INFO, abi.encode(NVDA), abi.encode(HyperCore.PerpAssetInfo("xyz:NVDA", 10, 3, 10, false)));
        _prices(NVDA, 140_000, 140_000); // $140, 3 size decimals
        _exists(address(desk), true);
        _position(address(desk), NVDA, 0);
        _set(HyperCore.MARGIN_SUMMARY, abi.encode(uint32(1), address(desk)), abi.encode(HyperCore.MarginSummary(100e6, 0, 0, 100e6)));
    }

    function test_orders_the_builder_dex_asset_and_reads_the_position_back() public {
        vm.prank(pool);
        uint256 id = desk.openIntent(9, NVDA_MARKET, 76_000, PX); // buy 0.076 NVDA
        assertEq(
            writer.data(0),
            abi.encodePacked(uint8(1), uint24(1), abi.encode(uint32(110_002), true, uint64(PX) * 100, uint64(76_000) * 100, false, uint8(3), uint128(id + 1)))
        );
        _position(address(desk), NVDA, 76); // 0.076, raw at 3 decimals
        skip(30 seconds);
        vm.prank(keeper);
        desk.confirm(id, 76_000, PX);
        assertEq(desk.expectedSzi(NVDA), 76);
    }

    function test_caps_use_the_builder_dex_account() public {
        // $100 on xyz at 3x carries $300: 2.2 NVDA ($308) is over it
        vm.prank(pool);
        vm.expectRevert(CoreDesk.OverCap.selector);
        desk.openIntent(9, NVDA_MARKET, 2_200_000, PX);
        vm.prank(pool);
        desk.openIntent(9, NVDA_MARKET, 2_100_000, PX); // $294
    }

    function test_only_markets_of_its_own_dex() public {
        _asset(BTC, BTC_SZ);
        _prices(BTC, 600_000, 600_000);
        vm.prank(pool);
        vm.expectRevert(CoreDesk.BadMarket.selector);
        desk.openIntent(9, BTC_MARKET, 1e6, 60_000e6);
    }

    function test_margin_moves_between_spot_and_the_builder_dex() public {
        vm.prank(keeper);
        desk.moveMargin(40e6);
        assertEq(
            writer.data(0),
            abi.encodePacked(uint8(1), uint24(13), abi.encode(address(desk), address(0), type(uint32).max, uint32(1), uint64(0), uint64(40e6) * 100))
        );
        vm.prank(keeper);
        desk.moveMargin(-30e6);
        assertEq(
            writer.data(1),
            abi.encodePacked(uint8(1), uint24(13), abi.encode(address(desk), address(0), uint32(1), type(uint32).max, uint64(0), uint64(30e6) * 100))
        );
        _set(HyperCore.MARGIN_SUMMARY, abi.encode(uint32(1), address(desk)), abi.encode(HyperCore.MarginSummary(100e6, 0, 240e6, 100e6)));
        vm.prank(keeper);
        vm.expectRevert(CoreDesk.OverCap.selector); // $240 of positions needs $80 at 3x
        desk.moveMargin(-20_000_001);
    }
}

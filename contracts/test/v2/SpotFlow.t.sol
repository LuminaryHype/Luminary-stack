// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPrintRegistry} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {HyperCore} from "../../src/v2/HyperCore.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {RefReader} from "../../src/v2/RefReader.sol";
import {SpotDeskH} from "../../src/v2/SpotDeskH.sol";
import {SpotLeg} from "../../src/v2/SpotLeg.sol";
import {HyperCoreSim, MockDepositWallet} from "./CoreDesk.t.sol";
import {Recorder, Token} from "./PoolV2.t.sol";

/// Spot calls on the HyperEVM pool with the remainder on HyperCore, on a simulated HyperCore with recording verifiers
/// (the circuit's own coverage is spot_clear_h's tests and src/shielded/v2/spotClear.check.ts --nargo).
contract SpotFlowTest is HyperCoreSim {
    uint32 constant SPOT = 7;
    uint32 constant PAIR = 140; // HyperCore spot pair UBTC/USDC
    uint64 constant UBTC_CORE = 197;
    PoolV2 pool;
    MarketRegistry registry;
    RefReader ref;
    SpotLeg leg;
    SpotDeskH desk;
    Recorder clearV;
    Token ubtc;
    Token usdc;
    address keeper = makeAddr("keeper");

    function setUp() public {
        vm.warp(1_000_000);
        _install();
        ubtc = new Token();
        usdc = new Token();
        registry = new MarketRegistry(address(this), address(this));
        MarketRegistry.Market memory m;
        m.kind = MarketRegistry.Kind.Spot;
        m.refSource = MarketRegistry.RefSource.HyperCore;
        m.asset = address(ubtc);
        m.quote = address(usdc);
        m.coreIndex = PAIR;
        m.unit = 100;
        m.bandBps = 100;
        m.maxAge = 60;
        m.callInterval = 300;
        m.listed = true;
        registry.setMarket(SPOT, m);
        Recorder any = new Recorder();
        pool = new PoolV2(address(this), PoolV2.Verifiers(any, any, any, any, any, any), registry, IPrintRegistry(address(new PrintRegistry())));
        pool.setQuote(address(usdc), address(0xfeed), 1, 1 hours);
        ref = new RefReader(registry, 100);
        leg = new SpotLeg(address(this), registry);
        clearV = new Recorder();
        desk = new SpotDeskH(address(this), pool, ref, leg, SpotDeskH.Verifiers(new Recorder(), clearV, new Recorder()));
        pool.setModule(address(desk), true);
        leg.setDesk(address(desk));
        leg.setKeeper(keeper);
        leg.setSlippage(50);
        leg.setLink(address(ubtc), UBTC_CORE, 6, 10);
        desk.setScheduler(address(this), true);

        // HyperCore: pair 140 = (UBTC 197, USDC 0); UBTC has 5 size and 10 wei decimals; $60,000
        _set(HyperCore.SPOT_INFO, abi.encode(PAIR), abi.encode(HyperCore.SpotInfo("@140", [UBTC_CORE, uint64(0)])));
        _set(HyperCore.TOKEN_INFO, abi.encode(UBTC_CORE), abi.encode(HyperCore.TokenInfo("UBTC", new uint64[](0), 0, address(0), address(ubtc), 5, 10, -4)));
        _spotPx(60_000);
        _exists(address(leg), true);
        _balances(10e10, 1_000_000e8); // 10 UBTC and $1M on HyperCore
    }

    function _spotPx(uint256 usd) internal {
        _set(HyperCore.SPOT_PX, abi.encode(PAIR), abi.encode(uint64(usd * 1000))); // 8 − 5 = 3 decimals
    }

    function _balances(uint64 baseWei, uint64 usdcWei) internal {
        _set(HyperCore.SPOT_BALANCE, abi.encode(address(leg), UBTC_CORE), abi.encode(HyperCore.SpotBalance(baseWei, 0, 0)));
        _set(HyperCore.SPOT_BALANCE, abi.encode(address(leg), uint64(0)), abi.encode(HyperCore.SpotBalance(usdcWei, 0, 0)));
    }

    function test_the_spot_reference_is_the_pairs_price() public view {
        (uint256 px, bool ok) = ref.price(SPOT);
        assertTrue(ok);
        assertEq(px, 60_000e6);
    }

    function _pinnedCall() internal returns (uint256 id) {
        uint64 callTime = uint64(block.timestamp + 300);
        id = desk.schedule(SPOT, callTime);
        SpotDeskH.Placement memory p;
        p.root = pool.EMPTY_ROOT();
        p.nullifier = bytes32(uint256(1));
        p.change = bytes32(uint256(2));
        p.commitment = bytes32(uint256(3));
        desk.placeOrder(id, p, "", "");
        vm.warp(callTime);
        desk.pin(id);
    }

    function test_spotleg_reads_the_fill_and_its_fee_from_its_own_balances() public {
        uint256 id = _pinnedCall();
        desk.hedge(id, 600_000); // a net buy of 0.6 UBTC
        SpotLeg.Intent memory t = leg.intents(0);
        assertEq(t.size, 600_000);
        assertEq(t.limitPx, 60_119_000_000, "60,000 * 1.003 * 0.999 = 60,119.82: 5 significant figures, rounded down for a buy");
        bytes memory want = abi.encodePacked(uint8(1), uint24(1), abi.encode(uint32(10_140), true, uint64(60_119_000_000) * 100, uint64(600_000) * 100, false, uint8(3), uint128(1)));
        assertEq(writer.data(0), want, "an IOC spot order on asset 10,000 + 140");

        vm.prank(keeper);
        vm.expectRevert(SpotLeg.Busy.selector); // no token moves while the order is open
        leg.toCore(address(ubtc), 1);
        vm.expectRevert(SpotLeg.TooEarly.selector);
        leg.settle(0);

        // HyperCore filled 0.5 UBTC net of its fee for $30,050 of USDC
        _balances(10e10 + 0.5e10, 1_000_000e8 - 30_050e8);
        vm.warp(block.timestamp + 30);
        leg.settle(0); // anyone
        t = leg.intents(0);
        assertEq(uint8(t.status), uint8(SpotLeg.Status.Filled));
        assertEq(t.filled, 500_000);
        assertEq(t.avgPx, 60_100e6, "the fee is in the price: $30,050 / 0.5");
    }

    function test_a_dropped_order_settles_as_nothing() public {
        uint256 id = _pinnedCall();
        desk.hedge(id, -400_000);
        vm.warp(block.timestamp + 30);
        leg.settle(0);
        assertEq(uint8(leg.intents(0).status), uint8(SpotLeg.Status.Failed));
        assertEq(leg.openCount(), 0);
    }

    function test_a_net_buy_brings_the_asset_in_and_pays_spotleg() public {
        uint256 id = _pinnedCall();
        desk.hedge(id, 600_000);
        _balances(10e10 + 0.5e10, 1_000_000e8 - 30_050e8);
        vm.warp(block.timestamp + 30);
        leg.settle(0);

        usdc.mint(address(pool), 100_000e6); // the buyers' locks
        uint256 paid = 54_050e6; // what the proof says the buyers paid; the sellers got 24,000
        SpotDeskH.Shard[] memory s = new SpotDeskH.Shard[](1);
        vm.expectRevert(SpotDeskH.BufferShort.selector); // the bought UBTC is not in the buffer yet
        desk.settle(id, s, new bytes[](1), paid, 24_000e6, "");
        ubtc.mint(address(leg), 0.5e8);
        vm.prank(keeper);
        leg.refill(address(ubtc), 0.5e8);
        desk.settle(id, s, new bytes[](1), paid, 24_000e6, "");
        assertEq(ubtc.balanceOf(address(pool)), 500_000 * 100, "0.5 UBTC into the pool");
        assertEq(usdc.balanceOf(address(leg)), 30_050e6, "the quote beyond the sellers' share to SpotLeg");
        assertEq(clearV.input(8), bytes32(uint256(500_000)), "the fill as SpotLeg read it");
        assertEq(clearV.input(9), bytes32(uint256(60_100e6)));
    }

    function test_settlement_waits_for_spotleg() public {
        uint256 id = _pinnedCall();
        desk.hedge(id, 600_000);
        vm.expectRevert(SpotDeskH.IntentOpen.selector);
        desk.settle(id, new SpotDeskH.Shard[](1), new bytes[](1), 0, 0, "");
    }

    function test_token_moves_go_between_its_own_accounts_only() public {
        ubtc.mint(address(leg), 2e6);
        vm.startPrank(keeper);
        leg.toCore(address(ubtc), 1e6);
        assertEq(ubtc.balanceOf(HyperCore.systemAddress(UBTC_CORE)), 1e6);
        leg.toEvm(address(ubtc), 1e6);
        assertEq(writer.data(0), abi.encodePacked(uint8(1), uint24(13), abi.encode(HyperCore.systemAddress(UBTC_CORE), address(0), type(uint32).max, type(uint32).max, UBTC_CORE, uint64(1e6) * 1e4)));
        vm.expectRevert(SpotLeg.NotLinked.selector);
        leg.toCore(address(usdc), 1);
        vm.stopPrank();
        vm.expectRevert(SpotLeg.NotKeeper.selector);
        leg.refill(address(ubtc), 1);
        vm.expectRevert(SpotLeg.NotDesk.selector);
        leg.openIntent(SPOT, 1000, 60_000e6);
    }

    function test_usdc_goes_to_core_through_its_deposit_wallet() public {
        MockDepositWallet wallet = new MockDepositWallet(address(usdc));
        _set(HyperCore.TOKEN_INFO, abi.encode(uint64(0)), abi.encode(HyperCore.TokenInfo("USDC", new uint64[](0), 0, address(0), address(wallet), 8, 8, -2)));
        leg.setLink(address(usdc), 0, 6, 8);
        usdc.mint(address(leg), 5e6);
        vm.prank(keeper);
        leg.toCore(address(usdc), 5e6);
        assertEq(usdc.balanceOf(address(wallet)), 5e6, "Circle's deposit wallet, not USDC's system address");
        assertEq(usdc.balanceOf(HyperCore.systemAddress(0)), 0);
        assertEq(wallet.lastFrom(), address(leg));
        assertEq(wallet.lastDex(), type(uint32).max);
    }
}

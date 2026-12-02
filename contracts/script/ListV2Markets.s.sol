// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {MarketRegistry} from "../src/v2/MarketRegistry.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";

/// @title ListV2Markets (HyperEVM mainnet, the tiny run: docs/v2-tiny-mainnet.md)
/// @notice The four V1 spot markets on PoolV2H, priced by Chainlink's USD feeds on HyperEVM directly (no relay), quoted
/// in Circle USDC with its own Chainlink feed, very low caps (about $100 an order, $500 a call), V1's fee owner at 5 bps.
///   OPEN=0 (default): markets written but not listed, and deposits of every token off: nothing reachable.
///   OPEN=1: markets listed and their tokens' deposits on. Run only once the screening gate is set on the pool.
///   PRIVATE_KEY: the tiny-run deployer (owner of the registry and the pool).
contract ListV2Markets is Script {
    // HyperEVM mainnet (chain 999), read live on 3 Dec 2026: each feed's description() and each token's symbol()
    address constant USDC = 0xb88339CB7199b77E23DB6E890353E22632Ba630f; // Circle USDC, 6 decimals
    address constant USDC_FEED = 0xA0Adc43ce7AfE3EE7d7eac3C994E178D0620223B; // USDC / USD
    bytes32 constant FEE_OWNER = 0x0105841814ba825ae4c8a9ccf0d4842a809065546a142782ddeb054a0bba4da6; // V1's (Elysium AuctionPool)
    uint16 constant FEE_BPS = 5;
    uint32 constant MAX_AGE = 25 hours; // Chainlink on HyperEVM: a 0.5% move or every 24 h
    uint256 constant USDC_MIN_LOCK = 25e6; // $25, as V1

    struct Spot {
        uint32 id;
        string name;
        address token;
        address feed;
        uint88 unit; // token base units per micro-unit
        uint128 orderCap; // micro-units
        uint128 callCap;
        uint256 minLock; // micro-units, as V1's minimum orders
    }

    function spots() internal pure returns (Spot[4] memory s) {
        s[0] = Spot(1, "UBTC", 0x9FDBdA0A5e284c32744D2f17Ee5c74B284993463, 0x71A2017296De30F4597B36FBD90b7e8Ec6E97A82, 100, 2_000, 10_000, 1_000);
        s[1] = Spot(2, "UETH", 0xBe6727B535545C67d5cAa73dEa54865B92CF7907, 0x017151e74fB3a393673B5B5149F53578c0Fa55B0, 1e12, 60_000, 300_000, 20_000);
        s[2] = Spot(3, "USOL", 0x068f321Fa8Fb9f0D135f290Ef6a3e2813e1c8A29, 0x20935EE640be2F556E6f45F7C9092364C464224D, 1_000, 1_500_000, 7_000_000, 500_000);
        s[3] = Spot(4, "WHYPE", 0x5555555555555555555555555555555555555555, 0xa5a72eF19F82A579431186402425593a559ed352, 1e12, 1_500_000, 7_500_000, 500_000);
    }

    function run() external {
        require(block.chainid == 999, "HyperEVM mainnet only");
        bool open = vm.envOr("OPEN", uint256(0)) == 1;
        string memory d = vm.readFile(string.concat(vm.projectRoot(), "/deployments/999-v2.json"));
        MarketRegistry registry = MarketRegistry(vm.parseJsonAddress(d, ".MarketRegistry"));
        PoolV2 pool = PoolV2(vm.parseJsonAddress(d, ".PoolV2H"));
        if (open) require(address(pool.gate()) != address(0), "set the screening gate before opening");

        vm.startBroadcast(vm.envUint("PRIVATE_KEY"));
        pool.setQuote(USDC, USDC_FEED, 1, MAX_AGE); // the real USDC feed instead of the deploy's fixed $1
        pool.setMinLock(USDC, USDC_MIN_LOCK);
        pool.setFee(FEE_OWNER, FEE_BPS);
        pool.setToken(USDC, open);
        Spot[4] memory s = spots();
        for (uint256 i; i < s.length; i++) {
            MarketRegistry.Market memory m;
            m.kind = MarketRegistry.Kind.Spot;
            m.refSource = MarketRegistry.RefSource.Chainlink;
            m.asset = s[i].token;
            m.quote = USDC;
            m.feed = s[i].feed;
            m.unit = s[i].unit;
            m.bandBps = 500;
            m.maxAge = MAX_AGE;
            m.callInterval = 1 hours;
            m.orderCap = s[i].orderCap;
            m.callCap = s[i].callCap;
            m.minParticipants = 2;
            m.listed = open;
            registry.setMarket(s[i].id, m);
            pool.setMinLock(s[i].token, s[i].minLock);
            pool.setToken(s[i].token, open);
            console.log(s[i].name, open ? "listed, deposits on" : "written, closed");
        }
        vm.stopBroadcast();
    }
}

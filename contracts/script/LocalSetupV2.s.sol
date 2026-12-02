// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {MarketRegistry} from "../src/v2/MarketRegistry.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";
import {MockAggregator} from "../test/mocks/MockAggregator.sol";
import {TestToken, UnitFeed} from "./DeployV2.s.sol";
import {AuctionPool} from "../src/AuctionPool.sol";
import {IPrintRegistry, IProofVerifier} from "../src/Interfaces.sol";
import {PrintRegistry} from "../src/PrintRegistry.sol";
import {Migrator} from "../src/v2/Migrator.sol";
import {HonkVerifier as AuctionClearHonk} from "../src/verifiers/AuctionClearVerifier.sol";
import {HonkVerifier as DepositHonk} from "../src/verifiers/DepositVerifier.sol";
import {HonkVerifier as OrderValidityHonk} from "../src/verifiers/OrderValidityVerifier.sol";
import {HonkVerifier as ReclaimHonk} from "../src/verifiers/ReclaimVerifier.sol";
import {HonkVerifier as TransactHonk} from "../src/verifiers/TransactVerifier.sol";
import {HonkVerifier as TreeUpdateHonk} from "../src/verifiers/TreeUpdateVerifier.sol";

/// Local runs only (circuits_v2/local-run.ts): on a V2 deployment made by DeployV2, lists spot market 1 (a test UETH at a
/// fixed $250 from a mock feed, against the deployment's test USDC) on PoolV2H and sets the pool's settlement fee. Never
/// for a real chain: the feed is a mock its deployer moves.
contract LocalSetupV2 is Script {
    function run() external {
        string memory d = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), "-v2.json"));
        PoolV2 pool = PoolV2(payable(vm.parseJsonAddress(d, ".PoolV2H")));
        MarketRegistry registry = MarketRegistry(vm.parseJsonAddress(d, ".MarketRegistry"));
        address usdc = vm.parseJsonAddress(d, ".usdc");
        uint256 pk = vm.envUint("PRIVATE_KEY");
        vm.startBroadcast(pk);
        address ueth = address(new TestToken("Test UETH", "tUETH", 18, vm.addr(pk), 1_000e18));
        MarketRegistry.Market memory m;
        m.kind = MarketRegistry.Kind.Spot;
        m.refSource = MarketRegistry.RefSource.Chainlink;
        m.asset = ueth;
        m.quote = usdc;
        m.feed = address(new MockAggregator("UETH / USD", vm.addr(pk), 250e8));
        m.unit = 1e12;
        m.bandBps = 500;
        m.maxAge = 1 hours;
        m.callInterval = 300;
        m.minParticipants = 1;
        m.listed = true;
        registry.setMarket(1, m);
        pool.setToken(ueth, true);
        pool.setFee(bytes32(uint256(424242)), 5);
        vm.stopBroadcast();
        console.log("UETH", ueth);
    }
}

/// Local runs only: a V1 AuctionPool with its real verifiers next to the V2 deployment, and the Migrator between it and
/// PoolV2H, so a V1 → V2 migration runs with real proofs. Writes deployments/<chain>-local-v1.json.
contract LocalMigrationV2 is Script {
    function run() external {
        string memory d = vm.readFile(string.concat("deployments/", vm.toString(block.chainid), "-v2.json"));
        PoolV2 poolH = PoolV2(payable(vm.parseJsonAddress(d, ".PoolV2H")));
        address usdc = vm.parseJsonAddress(d, ".usdc");
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address me = vm.addr(pk);
        vm.startBroadcast(pk);
        AuctionPool.Verifiers memory v = AuctionPool.Verifiers(
            IProofVerifier(address(new DepositHonk())),
            IProofVerifier(address(new TreeUpdateHonk())),
            IProofVerifier(address(new TransactHonk())),
            IProofVerifier(address(new OrderValidityHonk())),
            IProofVerifier(address(new AuctionClearHonk())),
            IProofVerifier(address(new ReclaimHonk()))
        );
        PrintRegistry prints = new PrintRegistry();
        AuctionPool v1 = new AuctionPool(me, v, IPrintRegistry(address(prints)), bytes32(uint256(424242)), 5);
        prints.setWriter(address(v1));
        v1.setMarket(usdc, address(new UnitFeed()), 1, false, 0, 1 hours);
        Migrator mig = new Migrator(v1, poolH);
        poolH.setMigrator(address(mig));
        vm.stopBroadcast();
        string memory k = "v1";
        vm.serializeAddress(k, "AuctionPool", address(v1));
        string memory json = vm.serializeAddress(k, "Migrator", address(mig));
        vm.writeJson(json, string.concat("deployments/", vm.toString(block.chainid), "-local-v1.json"));
    }
}

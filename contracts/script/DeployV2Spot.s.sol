// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {IPrintRegistry, IProofVerifier, IScreeningGate} from "../src/Interfaces.sol";
import {PrintRegistry} from "../src/PrintRegistry.sol";
import {ScreeningGate} from "../src/ScreeningGate.sol";
import {HonkVerifier as TreeUpdateHonk} from "../src/verifiers/TreeUpdateVerifier.sol";
import {MarketRegistry} from "../src/v2/MarketRegistry.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";
import {HonkVerifier as AuctionClearV2Honk} from "../src/v2/verifiers/AuctionClearV2Verifier.sol";
import {HonkVerifier as DepositV2Honk} from "../src/v2/verifiers/DepositV2Verifier.sol";
import {HonkVerifier as OrderValidityV2Honk} from "../src/v2/verifiers/OrderValidityV2Verifier.sol";
import {HonkVerifier as ReclaimV2Honk} from "../src/v2/verifiers/ReclaimV2Verifier.sol";
import {HonkVerifier as TransactV2Honk} from "../src/v2/verifiers/TransactV2Verifier.sol";

/// @title DeployV2Spot (Elysium mainnet, 99901)
/// @notice V2 spot on Elysium, where every user transaction fits a block (HyperEVM's normal blocks hold 2M gas and a V2
/// proof needs ~3.9M). Only what spot needs: the registry, PoolV2 with its real verifiers, V1's ScreeningGate design
/// (V1's operator posts association roots; a proof required for value leaving the pool), and V1's four markets priced by
/// the same mirrored Chainlink feeds V1 uses, quoted in Elysium's USDC, very low caps (about $100 an order, $500 a call),
/// V1's fee owner at 5 bps, 192 orders a call.
///   OPEN=0 (default): markets written but not listed, deposits off. OPEN=1 (with DEPLOYED=1: reuse the manifest's
///   contracts): list them and allow deposits.
///   PRIVATE_KEY: the V2 deployer (owns everything here; roles move to a Safe before caps rise).
contract DeployV2Spot is Script {
    address constant OPERATOR = 0x55e6c7FEb545Eb74D09178Db02827381Aed164B7; // V1's operator: poster of association roots
    bytes32 constant FEE_OWNER = 0x0105841814ba825ae4c8a9ccf0d4842a809065546a142782ddeb054a0bba4da6; // V1's
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65; // Elysium USDC (bridged from HyperEVM), 6 decimals
    address constant USDC_FEED = 0x8020D819290278E51F79848EC641704d004AF472; // PriceMirror: USDC / USD
    uint32 constant MAX_AGE = 25 hours; // Chainlink's 24 h heartbeat plus the relay

    struct Spot {
        uint32 id;
        string name;
        address token;
        address feed; // V1's mirrored Chainlink feed on Elysium
        uint88 unit;
        uint128 orderCap;
        uint128 callCap;
        uint256 minLock;
    }

    function spots() internal pure returns (Spot[4] memory s) {
        s[0] = Spot(1, "UBTC", 0xE9C29585EAe4B9a55b02a9605AEa892B40d972E8, 0xfa7BF66912bcf7626ef9e5926a9732De5b4E231a, 100, 2_000, 10_000, 1_000);
        s[1] = Spot(2, "UETH", 0x7A66A75fe41Bc26867C17fe1bc7D1C076EBd4eCd, 0x1B8706d53D595977993e80d521c55680e6B92c91, 1e12, 60_000, 300_000, 20_000);
        s[2] = Spot(3, "USOL", 0xd78eC40Ac7412069cA0f223413c7E5E1d18f4315, 0x7d29232C923d0aB591760824E0f3512aeD239740, 1_000, 1_500_000, 7_000_000, 500_000);
        s[3] = Spot(4, "WHYPE", 0xbA876237B0F021A6c6D852d6c26E107997cC5E81, 0x5EfF25C1641A88A29a65D4730f090b06adB4B344, 1e12, 1_500_000, 7_500_000, 500_000);
    }

    function run() external {
        require(block.chainid == 99901, "Elysium mainnet only");
        bool open = vm.envOr("OPEN", uint256(0)) == 1;
        string memory path = string.concat(vm.projectRoot(), "/deployments/99901-v2.json");
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address me = vm.addr(pk);
        MarketRegistry registry;
        PoolV2 pool;
        ScreeningGate gate;

        vm.startBroadcast(pk);
        if (vm.envOr("DEPLOYED", uint256(0)) == 1) {
            string memory d = vm.readFile(path);
            registry = MarketRegistry(vm.parseJsonAddress(d, ".MarketRegistry"));
            pool = PoolV2(vm.parseJsonAddress(d, ".PoolV2"));
            gate = ScreeningGate(vm.parseJsonAddress(d, ".ScreeningGate"));
        } else {
            registry = new MarketRegistry(me, me);
            PrintRegistry prints = new PrintRegistry();
            pool = new PoolV2(
                me,
                PoolV2.Verifiers(
                    IProofVerifier(address(new DepositV2Honk())),
                    IProofVerifier(address(new TreeUpdateHonk())),
                    IProofVerifier(address(new TransactV2Honk())),
                    IProofVerifier(address(new OrderValidityV2Honk())),
                    IProofVerifier(address(new AuctionClearV2Honk())),
                    IProofVerifier(address(new ReclaimV2Honk()))
                ),
                registry,
                IPrintRegistry(address(prints))
            );
            prints.setWriter(address(pool));
            pool.setGuardian(me);
            pool.setScheduler(me, true);
            pool.setMaxOrders(192);
            pool.setQuote(USDC, USDC_FEED, 1, MAX_AGE);
            pool.setMinLock(USDC, 25e6);
            pool.setFee(FEE_OWNER, 5);
            gate = new ScreeningGate(me, OPERATOR);
            gate.setAssociationRequired(true);
            pool.setGate(IScreeningGate(address(gate)));
        }
        if (open) require(address(pool.gate()) == address(gate) && gate.associationRequired(), "screening must be on before opening");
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
        }
        vm.stopBroadcast();

        string memory k = "v2spot";
        vm.serializeAddress(k, "MarketRegistry", address(registry));
        vm.serializeAddress(k, "ScreeningGate", address(gate));
        vm.serializeAddress(k, "usdc", USDC);
        vm.serializeUint(k, "chainId", block.chainid);
        string memory out = vm.serializeAddress(k, "PoolV2", address(pool));
        vm.writeJson(out, path);
        console.log("PoolV2", address(pool), open ? "OPEN" : "closed");
    }
}

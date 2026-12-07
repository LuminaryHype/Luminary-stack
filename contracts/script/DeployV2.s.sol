// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {IPrintRegistry, IProofVerifier} from "../src/Interfaces.sol";
import {PrintRegistry} from "../src/PrintRegistry.sol";
import {HonkVerifier as TreeUpdateHonk} from "../src/verifiers/TreeUpdateVerifier.sol";
import {CoreDesk} from "../src/v2/CoreDesk.sol";
import {LaneDesk} from "../src/v2/LaneDesk.sol";
import {LumiStaking} from "../src/v2/LumiStaking.sol";
import {FundingRebate, IReserve, IStakes, ListingGov, OperatorBonds} from "../src/v2/LumiToken.sol";
import {MarketRegistry} from "../src/v2/MarketRegistry.sol";
import {OutcomeDesk} from "../src/v2/OutcomeDesk.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";
import {PositionDesk} from "../src/v2/PositionDesk.sol";
import {RefReader} from "../src/v2/RefReader.sol";
import {Reserve} from "../src/v2/Reserve.sol";
import {SpotDeskH} from "../src/v2/SpotDeskH.sol";
import {SpotLeg} from "../src/v2/SpotLeg.sol";
import {SquareDesk} from "../src/v2/SquareDesk.sol";
import {SquareVault} from "../src/v2/SquareVault.sol";
import {IFundingSource, TicketBook} from "../src/v2/TicketBook.sol";
import {TicketDesk} from "../src/v2/TicketDesk.sol";
import {TierPerks} from "../src/v2/TierPerks.sol";
import {HonkVerifier as AuctionClearV2Honk} from "../src/v2/verifiers/AuctionClearV2Verifier.sol";
import {HonkVerifier as DepositV2Honk} from "../src/v2/verifiers/DepositV2Verifier.sol";
import {HonkVerifier as OrderValidityV2Honk} from "../src/v2/verifiers/OrderValidityV2Verifier.sol";
import {HonkVerifier as OutcomeClaimHonk} from "../src/v2/verifiers/OutcomeClaimVerifier.sol";
import {HonkVerifier as OutcomeCrossHonk} from "../src/v2/verifiers/OutcomeCrossVerifier.sol";
import {HonkVerifier as OutcomeOrderHonk} from "../src/v2/verifiers/OutcomeOrderVerifier.sol";
import {HonkVerifier as OutcomeReclaimHonk} from "../src/v2/verifiers/OutcomeReclaimVerifier.sol";
import {HonkVerifier as ReclaimV2Honk} from "../src/v2/verifiers/ReclaimV2Verifier.sol";
import {HonkVerifier as SpotClearHHonk} from "../src/v2/verifiers/SpotClearHVerifier.sol";
import {HonkVerifier as SquareClearHonk} from "../src/v2/verifiers/SquareClearVerifier.sol";
import {HonkVerifier as SquareOrderHonk} from "../src/v2/verifiers/SquareOrderVerifier.sol";
import {HonkVerifier as SquareReclaimHonk} from "../src/v2/verifiers/SquareReclaimVerifier.sol";
import {HonkVerifier as TicketClaimHonk} from "../src/v2/verifiers/TicketClaimVerifier.sol";
import {HonkVerifier as TicketClearV2Honk} from "../src/v2/verifiers/TicketClearV2Verifier.sol";
import {HonkVerifier as TicketMarginHonk} from "../src/v2/verifiers/TicketMarginVerifier.sol";
import {HonkVerifier as TicketOrderHonk} from "../src/v2/verifiers/TicketOrderVerifier.sol";
import {HonkVerifier as TicketReclaimHonk} from "../src/v2/verifiers/TicketReclaimVerifier.sol";
import {HonkVerifier as TierClaimHonk} from "../src/v2/verifiers/TierClaimVerifier.sol";
import {HonkVerifier as TransactV2Honk} from "../src/v2/verifiers/TransactV2Verifier.sol";

/// A plain 6-decimal test token for runs without one (local dry runs; the test LUMI everywhere).
contract TestToken {
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory name_, string memory symbol_, uint8 decimals_, address to, uint256 supply) {
        name = name_;
        symbol = symbol_;
        decimals = decimals_;
        totalSupply = supply;
        balanceOf[to] = supply;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (allowance[from][msg.sender] != type(uint256).max) allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// $1.00 with a fresh round, for the quote on testnet only (mainnet takes the relayed Chainlink USDC/USD feed).
contract UnitFeed {
    function decimals() external pure returns (uint8) {
        return 8;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, 1e8, block.timestamp, block.timestamp, 1);
    }
}

/// @title DeployV2 (testnet first; docs/v2-testnet-plan.md P0)
/// @notice Every V2 contract with its real verifiers, wired as the flow tests wire them, small caps everywhere, roles on
/// the deployer (a testnet-only key). Markets are listed afterwards (ListV2Markets), once P2 has confirmed the HyperCore
/// indices on the target chain. Writes deployments/<chain>-v2.json; PostDeployCheckV2 reads it back.
///   PRIVATE_KEY   the testnet deployer (never a mainnet key)
///   V2_USDC       the quote token on this chain (0: deploy a test USDC, local dry runs only)
///   V2_USDC_CORE  its HyperCore token index (0 on testnet and mainnet alike for USDC)
///   V2_USDC_FEED  its USD feed (0: a fixed $1 feed, testnet only)
///   V2_TINY       1: the tiny private mainnet run (docs/v2-tiny-mainnet.md): caps of $100 HyperCore notional and $20 a
///                 lane epoch. HyperEVM mainnet (999) refuses to deploy without it, and without the real USDC
contract DeployV2 is Script {
    struct Out {
        MarketRegistry registry;
        PoolV2 poolH;
        PoolV2 poolE;
        RefReader ref;
        CoreDesk core;
        Reserve reserve;
        TicketBook book;
        TicketDesk tickets;
        PositionDesk positions;
        SquareVault vault;
        SquareDesk squares;
        SpotLeg leg;
        SpotDeskH spot;
        OutcomeDesk outcomes;
        LaneDesk laneE;
        LaneDesk laneH;
        LumiStaking staking;
        TierPerks perks;
        OperatorBonds bonds;
        FundingRebate rebate;
        ListingGov gov;
        address usdc;
        address lumi;
    }

    uint256 NOTIONAL_CAP = 10_000e6; // $10,000 of HyperCore exposure in all ($100 on the tiny run)
    uint256 LANE_CAP = 1_000e6; // $1,000 per epoch each way ($20 on the tiny run)

    function run() external returns (Out memory o) {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address me = vm.addr(pk);
        vm.startBroadcast(pk);
        o.usdc = vm.envOr("V2_USDC", address(0));
        if (vm.envOr("V2_TINY", uint256(0)) == 1) (NOTIONAL_CAP, LANE_CAP) = (100e6, 20e6);
        if (block.chainid == 999) require(NOTIONAL_CAP == 100e6 && o.usdc != address(0), "mainnet: the tiny run only, with the real USDC");
        if (o.usdc == address(0)) o.usdc = address(new TestToken("Test USDC", "tUSDC", 6, me, 1_000_000e6));
        o.lumi = address(new TestToken("Test LUMI", "tLUMI", 18, me, 1_000_000_000e18));
        _core(o, me);
        _products(o, me);
        _lumi(o, me);
        vm.stopBroadcast();
        _write(o);
    }

    function _pool(MarketRegistry registry, address me, address usdc, address feed) private returns (PoolV2 pool) {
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
        pool.setQuote(usdc, feed, 1, 1 hours);
        pool.setToken(usdc, true);
        pool.setGuardian(me);
        pool.setScheduler(me, true);
    }

    function _core(Out memory o, address me) private {
        o.registry = new MarketRegistry(me, me);
        address feed = vm.envOr("V2_USDC_FEED", address(0));
        if (feed == address(0)) feed = address(new UnitFeed());
        o.poolH = _pool(o.registry, me, o.usdc, feed);
        o.poolH.setMaxOrders(192); // a 4-shard settlement (32.6M gas) is over HyperEVM's 30M big blocks: 3 shards fit
        o.poolE = _pool(o.registry, me, o.usdc, feed); // stands in for Elysium's pool where Elysium has no testnet
        o.ref = new RefReader(o.registry, 100);
        o.core = new CoreDesk(me, o.registry, o.usdc, uint64(vm.envOr("V2_USDC_CORE", uint256(0))), 0);
        o.core.setKeeper(me);
        o.core.setGuardian(me);
        o.core.setLimits(30, 30, 30 seconds, NOTIONAL_CAP);
        o.reserve = new Reserve(me, o.usdc);
        // lanes between the two pools
        o.laneE = new LaneDesk(me, o.poolE);
        o.laneH = new LaneDesk(me, o.poolH);
        o.poolE.setModule(address(o.laneE), true);
        o.poolH.setModule(address(o.laneH), true);
        o.laneE.setAttester(me, true, 1);
        o.laneH.setAttester(me, true, 1);
        o.laneE.setEpochCap(o.usdc, LANE_CAP);
        o.laneH.setEpochCap(o.usdc, LANE_CAP);
    }

    function _products(Out memory o, address me) private {
        // Capped Tickets and perps
        o.book = new TicketBook(me, o.registry, o.ref);
        o.tickets = new TicketDesk(
            me,
            o.poolH,
            o.ref,
            o.book,
            o.core,
            TicketDesk.Verifiers(
                IProofVerifier(address(new TicketOrderHonk())), IProofVerifier(address(new TicketClearV2Honk())), IProofVerifier(address(new TicketReclaimHonk()))
            )
        );
        o.positions = new PositionDesk(o.tickets, IProofVerifier(address(new TicketClaimHonk())), IProofVerifier(address(new TicketMarginHonk())));
        o.tickets.setPositions(address(o.positions));
        o.tickets.setScheduler(me, true);
        o.tickets.setFundingKeeper(me);
        o.book.setFundingSource(IFundingSource(address(o.tickets)));
        o.poolH.setModule(address(o.tickets), true);
        o.poolH.setModule(address(o.positions), true);
        o.core.setPool(address(o.tickets), true);
        // Square Notes
        o.vault = new SquareVault(me, o.registry, o.ref, o.core, o.reserve);
        o.squares = new SquareDesk(
            me,
            o.poolH,
            o.vault,
            SquareDesk.Verifiers(
                IProofVerifier(address(new SquareOrderHonk())), IProofVerifier(address(new SquareClearHonk())), IProofVerifier(address(new SquareReclaimHonk()))
            )
        );
        o.vault.setSettler(address(o.squares));
        o.vault.setKeeper(me);
        o.squares.setScheduler(me, true);
        o.squares.setFee(10);
        o.poolH.setModule(address(o.squares), true);
        o.core.setPool(address(o.vault), true);
        // spot remainder routing on H
        o.leg = new SpotLeg(me, o.registry);
        o.spot = new SpotDeskH(
            me,
            o.poolH,
            o.ref,
            o.leg,
            SpotDeskH.Verifiers(
                IProofVerifier(address(new OrderValidityV2Honk())), IProofVerifier(address(new SpotClearHHonk())), IProofVerifier(address(new ReclaimV2Honk()))
            )
        );
        o.leg.setDesk(address(o.spot));
        o.leg.setKeeper(me);
        o.spot.setScheduler(me, true);
        o.poolH.setModule(address(o.spot), true);
        // outcome markets
        o.outcomes = new OutcomeDesk(
            me,
            o.poolH,
            o.usdc,
            OutcomeDesk.Verifiers(
                IProofVerifier(address(new OutcomeOrderHonk())),
                IProofVerifier(address(new OutcomeCrossHonk())),
                IProofVerifier(address(new OutcomeReclaimHonk())),
                IProofVerifier(address(new OutcomeClaimHonk()))
            )
        );
        o.outcomes.setScheduler(me, true);
        o.outcomes.setRoles(me, me);
        o.outcomes.setFee(10);
        o.poolH.setModule(address(o.outcomes), true);
    }

    function _lumi(Out memory o, address me) private {
        o.staking = new LumiStaking(me, o.lumi, [uint128(1_000e18), 10_000e18, 50_000e18, 250_000e18]);
        o.staking.setRoles(me, me);
        o.perks = new TierPerks(me, o.poolE, o.staking, IProofVerifier(address(new TierClaimHonk())), o.usdc);
        o.perks.setPerk([uint128(1e6), 2e6, 5e6, 10e6]);
        o.poolE.setModule(address(o.perks), true);
        o.bonds = new OperatorBonds(me, o.lumi);
        o.rebate = new FundingRebate(me, o.usdc, IReserve(address(o.reserve)));
        o.rebate.set(me, 100e6);
        o.gov = new ListingGov(o.lumi, IStakes(address(o.staking)));
        // FeeSplitter and BurnRouter tie LUMI to revenue: not deployed until the legal opinion (v2.md review notes)
    }

    function _write(Out memory o) private {
        string memory k = "v2";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", block.number);
        vm.serializeAddress(k, "usdc", o.usdc);
        vm.serializeAddress(k, "lumi", o.lumi);
        vm.serializeAddress(k, "MarketRegistry", address(o.registry));
        vm.serializeAddress(k, "PoolV2H", address(o.poolH));
        vm.serializeAddress(k, "PoolV2E", address(o.poolE));
        vm.serializeAddress(k, "RefReader", address(o.ref));
        vm.serializeAddress(k, "CoreDesk", address(o.core));
        vm.serializeAddress(k, "Reserve", address(o.reserve));
        vm.serializeAddress(k, "TicketBook", address(o.book));
        vm.serializeAddress(k, "TicketDesk", address(o.tickets));
        vm.serializeAddress(k, "PositionDesk", address(o.positions));
        vm.serializeAddress(k, "SquareVault", address(o.vault));
        vm.serializeAddress(k, "SquareDesk", address(o.squares));
        vm.serializeAddress(k, "SpotLeg", address(o.leg));
        vm.serializeAddress(k, "SpotDeskH", address(o.spot));
        vm.serializeAddress(k, "OutcomeDesk", address(o.outcomes));
        vm.serializeAddress(k, "LaneDeskE", address(o.laneE));
        vm.serializeAddress(k, "LaneDeskH", address(o.laneH));
        vm.serializeAddress(k, "LumiStaking", address(o.staking));
        vm.serializeAddress(k, "TierPerks", address(o.perks));
        vm.serializeAddress(k, "OperatorBonds", address(o.bonds));
        vm.serializeAddress(k, "FundingRebate", address(o.rebate));
        string memory json = vm.serializeAddress(k, "ListingGov", address(o.gov));
        string memory path = string.concat("deployments/", vm.toString(block.chainid), "-v2.json");
        vm.writeJson(json, path);
        console.log("DeployV2: wrote", path);
    }
}

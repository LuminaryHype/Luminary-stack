// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {PostDeployCheck} from "./PostDeployCheck.s.sol";
import {CoreDesk} from "../src/v2/CoreDesk.sol";
import {LaneDesk} from "../src/v2/LaneDesk.sol";
import {OutcomeDesk} from "../src/v2/OutcomeDesk.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";
import {PositionDesk} from "../src/v2/PositionDesk.sol";
import {SpotDeskH} from "../src/v2/SpotDeskH.sol";
import {SpotLeg} from "../src/v2/SpotLeg.sol";
import {SquareDesk} from "../src/v2/SquareDesk.sol";
import {SquareVault} from "../src/v2/SquareVault.sol";
import {TicketBook} from "../src/v2/TicketBook.sol";
import {TicketDesk} from "../src/v2/TicketDesk.sol";
import {TierPerks} from "../src/v2/TierPerks.sol";

/// @title PostDeployCheckV2 (docs/v2-testnet-plan.md P1)
/// @notice Reads deployments/<chain>-v2.json back from the chain: every V2 contract and every verifier is this build's code
/// (V1's comparison: immutables, linked libraries and metadata masked), each desk runs on the right pool with the right
/// verifiers, its module is registered there and nowhere else, the set-once links point where they should, and the
/// caps are the small testnet ones. Reverts naming the count of problems.
contract PostDeployCheckV2 is PostDeployCheck {
    /// One part per call: each reads many large artifacts, and a call's memory only grows (script/check-v2.sh runs all).
    uint256 public constant PARTS = 9;

    function run() external override {
        for (uint256 k; k < PARTS; k++) part(k);
    }

    function part(uint256 k) public {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), "-v2.json"));
        failures = 0;
        if (k < 4) _codes(json, k * 6, k == 3 ? 21 : k * 6 + 6);
        else if (k == 4) _poolVerifiers(PoolV2(_a(json, "PoolV2H")));
        else if (k == 5) _poolVerifiers(PoolV2(_a(json, "PoolV2E")));
        else if (k == 6) _ticketAndSquareVerifiers(json);
        else if (k == 7) _spotOutcomeTierVerifiers(json);
        else {
            _wiring(json);
            _links(json);
        }
        if (failures > 0) revert(string.concat("V2 check part ", vm.toString(k), " FAILED: ", vm.toString(failures), " problem(s)"));
        console2.log("V2 check part passed:", k);
    }

    function _a(string memory json, string memory key) private pure returns (address) {
        return vm.parseJsonAddress(json, string.concat(".", key));
    }

    /// 1. every contract is this build's code
    function _codes(string memory json, uint256 from, uint256 to) private {
        string[21] memory keys = [
            "PoolV2H", "PoolV2E", "MarketRegistry", "RefReader", "CoreDesk", "Reserve", "TicketBook", "TicketDesk", "PositionDesk", "SquareVault",
            "SquareDesk", "SpotLeg", "SpotDeskH", "OutcomeDesk", "LaneDeskE", "LaneDeskH", "LumiStaking", "TierPerks", "OperatorBonds",
            "FundingRebate", "ListingGov"
        ];
        string[21] memory names = [
            "PoolV2", "PoolV2", "MarketRegistry", "RefReader", "CoreDesk", "Reserve", "TicketBook", "TicketDesk", "PositionDesk", "SquareVault",
            "SquareDesk", "SpotLeg", "SpotDeskH", "OutcomeDesk", "LaneDesk", "LaneDesk", "LumiStaking", "TierPerks", "OperatorBonds",
            "FundingRebate", "ListingGov"
        ];
        for (uint256 i = from; i < to; i++) {
            bool token = i >= 18; // OperatorBonds, FundingRebate and ListingGov live in LumiToken.sol
            _same(_a(json, keys[i]), string.concat(token ? "LumiToken" : names[i], ".sol"), names[i]);
        }
    }

    /// 2. each verifier slot holds the verifier of its own circuit
    function _poolVerifiers(PoolV2 pool) private {
        _same(address(pool.depositVerifier()), "DepositV2Verifier.sol", "HonkVerifier");
        _same(address(pool.treeVerifier()), "TreeUpdateVerifier.sol", "HonkVerifier");
        _same(address(pool.transactVerifier()), "TransactV2Verifier.sol", "HonkVerifier");
        _same(address(pool.orderVerifier()), "OrderValidityV2Verifier.sol", "HonkVerifier");
        _same(address(pool.clearVerifier()), "AuctionClearV2Verifier.sol", "HonkVerifier");
        _same(address(pool.reclaimVerifier()), "ReclaimV2Verifier.sol", "HonkVerifier");
    }

    function _ticketAndSquareVerifiers(string memory json) private {
        TicketDesk tickets = TicketDesk(_a(json, "TicketDesk"));
        _same(address(tickets.orderVerifier()), "TicketOrderVerifier.sol", "HonkVerifier");
        _same(address(tickets.clearVerifier()), "TicketClearV2Verifier.sol", "HonkVerifier");
        _same(address(tickets.reclaimVerifier()), "TicketReclaimVerifier.sol", "HonkVerifier");
        PositionDesk positions = PositionDesk(_a(json, "PositionDesk"));
        _same(address(positions.claimVerifier()), "TicketClaimVerifier.sol", "HonkVerifier");
        _same(address(positions.marginVerifier()), "TicketMarginVerifier.sol", "HonkVerifier");
        SquareDesk squares = SquareDesk(_a(json, "SquareDesk"));
        _same(address(squares.orderVerifier()), "SquareOrderVerifier.sol", "HonkVerifier");
        _same(address(squares.clearVerifier()), "SquareClearVerifier.sol", "HonkVerifier");
        _same(address(squares.reclaimVerifier()), "SquareReclaimVerifier.sol", "HonkVerifier");
    }

    function _spotOutcomeTierVerifiers(string memory json) private {
        SpotDeskH spot = SpotDeskH(_a(json, "SpotDeskH"));
        _same(address(spot.orderVerifier()), "OrderValidityV2Verifier.sol", "HonkVerifier");
        _same(address(spot.clearVerifier()), "SpotClearHVerifier.sol", "HonkVerifier");
        _same(address(spot.reclaimVerifier()), "ReclaimV2Verifier.sol", "HonkVerifier");
        OutcomeDesk outcomes = OutcomeDesk(_a(json, "OutcomeDesk"));
        _same(address(outcomes.orderVerifier()), "OutcomeOrderVerifier.sol", "HonkVerifier");
        _same(address(outcomes.crossVerifier()), "OutcomeCrossVerifier.sol", "HonkVerifier");
        _same(address(outcomes.reclaimVerifier()), "OutcomeReclaimVerifier.sol", "HonkVerifier");
        _same(address(outcomes.claimVerifier()), "OutcomeClaimVerifier.sol", "HonkVerifier");
        _same(address(TierPerks(_a(json, "TierPerks")).verifier()), "TierClaimVerifier.sol", "HonkVerifier");
    }

    /// 3. each desk on its pool, its module registered there and nowhere else
    function _wiring(string memory json) private {
        PoolV2 poolH = PoolV2(_a(json, "PoolV2H"));
        PoolV2 poolE = PoolV2(_a(json, "PoolV2E"));
        string[6] memory onH = ["TicketDesk", "PositionDesk", "SquareDesk", "SpotDeskH", "OutcomeDesk", "LaneDeskH"];
        for (uint256 i; i < onH.length; i++) {
            _check(poolH.isModule(_a(json, onH[i])), string.concat(onH[i], " is a pool H module"), _a(json, onH[i]));
            _check(!poolE.isModule(_a(json, onH[i])), string.concat(onH[i], " is not a pool E module"), _a(json, onH[i]));
        }
        _check(poolE.isModule(_a(json, "LaneDeskE")) && poolE.isModule(_a(json, "TierPerks")), "pool E modules are registered", address(poolE));
        _check(!poolH.isModule(_a(json, "TierPerks")) && !poolH.isModule(_a(json, "LaneDeskE")), "pool E modules are not on pool H", address(poolH));
        _check(address(TicketDesk(_a(json, "TicketDesk")).pool()) == address(poolH), "tickets on pool H", _a(json, "TicketDesk"));
        _check(address(SquareDesk(_a(json, "SquareDesk")).pool()) == address(poolH), "Squares on pool H", _a(json, "SquareDesk"));
        _check(address(SpotDeskH(_a(json, "SpotDeskH")).pool()) == address(poolH), "spot on pool H", _a(json, "SpotDeskH"));
        _check(address(OutcomeDesk(_a(json, "OutcomeDesk")).pool()) == address(poolH), "outcomes on pool H", _a(json, "OutcomeDesk"));
        _check(address(LaneDesk(_a(json, "LaneDeskE")).pool()) == address(poolE), "lane E on pool E", _a(json, "LaneDeskE"));
        _check(address(LaneDesk(_a(json, "LaneDeskH")).pool()) == address(poolH), "lane H on pool H", _a(json, "LaneDeskH"));
        _check(address(poolH.registry()) == _a(json, "MarketRegistry") && address(poolE.registry()) == _a(json, "MarketRegistry"), "one market registry", address(poolH));
    }

    /// 4. the set-once links, and the small testnet caps
    function _links(string memory json) private {
        TicketDesk tickets = TicketDesk(_a(json, "TicketDesk"));
        SquareVault vault = SquareVault(_a(json, "SquareVault"));
        CoreDesk core = CoreDesk(_a(json, "CoreDesk"));
        TierPerks perks = TierPerks(_a(json, "TierPerks"));
        _check(tickets.positions() == _a(json, "PositionDesk"), "tickets: positions linked", address(tickets));
        _check(address(TicketBook(_a(json, "TicketBook")).fundingSource()) == address(tickets), "ticket book: funding from the desk", _a(json, "TicketBook"));
        _check(vault.settler() == _a(json, "SquareDesk") && address(vault.desk()) == address(core), "Square vault: settled by its desk, hedged by CoreDesk", address(vault));
        _check(SpotLeg(_a(json, "SpotLeg")).desk() == _a(json, "SpotDeskH"), "SpotLeg serves SpotDeskH", _a(json, "SpotLeg"));
        _check(core.isPool(address(tickets)) && core.isPool(address(vault)), "CoreDesk takes intents from tickets and the vault", address(core));
        _check(address(perks.pool()) == _a(json, "PoolV2E") && address(perks.staking()) == _a(json, "LumiStaking"), "perks: pool E, staking roots", address(perks));
        _check(core.notionalCap() <= 10_000e6, "CoreDesk notional cap is the testnet one", address(core));
        _check(PoolV2(payable(_a(json, "PoolV2H"))).maxOrders() == 192, "PoolV2H: calls hold at most 192 orders (3 shards fit a HyperEVM block)", _a(json, "PoolV2H"));
        address usdc = _a(json, "usdc");
        _check(
            LaneDesk(_a(json, "LaneDeskE")).epochCap(usdc) <= 1_000e6 && LaneDesk(_a(json, "LaneDeskH")).epochCap(usdc) <= 1_000e6,
            "lane caps are the testnet ones",
            _a(json, "LaneDeskE")
        );
    }
}

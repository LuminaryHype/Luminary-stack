// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {IProofVerifier} from "../src/Interfaces.sol";
import {CoreDesk} from "../src/v2/CoreDesk.sol";
import {MarketRegistry} from "../src/v2/MarketRegistry.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";
import {PositionDesk} from "../src/v2/PositionDesk.sol";
import {RefReader} from "../src/v2/RefReader.sol";
import {IFundingSource, TicketBook} from "../src/v2/TicketBook.sol";
import {TicketDesk} from "../src/v2/TicketDesk.sol";
import {HonkVerifier as TicketClaimHonkH} from "../src/v2/verifiers-h/TicketClaimVerifierH.sol";
import {HonkVerifier as TicketClearV2HonkH} from "../src/v2/verifiers-h/TicketClearV2VerifierH.sol";
import {HonkVerifier as TicketMarginHonkH} from "../src/v2/verifiers-h/TicketMarginVerifierH.sol";
import {HonkVerifier as TicketOrderHonkH} from "../src/v2/verifiers-h/TicketOrderVerifierH.sol";
import {HonkVerifier as TicketReclaimHonkH} from "../src/v2/verifiers-h/TicketReclaimVerifierH.sol";

/// @title DeployV2Perps (HyperEVM mainnet, V2 private perps stage P3b)
/// @notice A new TicketBook, TicketDesk and PositionDesk with the HyperEVM builds of their verifiers
/// (circuits_v2/hyper-verifiers.py: inversions batched; a perps clearing shard verifies in 8.7M gas on HyperEVM instead of
/// 27.2M, so a settlement fits a 30M big block). The pool, the market registry, the reference reader and CoreDesk (with
/// its HyperCore account) stay: the new desks become the pool's modules and CoreDesk's product, the old ones are removed.
/// Reads and rewrites deployments/<chain>-v2.json (the old addresses are printed, and recorded in docs/v2-perps-plan.md).
///   PRIVATE_KEY: the V2 deployer (owner of the pool, the registry and CoreDesk).
contract DeployV2Perps is Script {
    struct Old {
        address tickets;
        address positions;
        address book;
    }

    function run() external {
        string memory path = string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), "-v2.json");
        string memory d = vm.readFile(path);
        PoolV2 pool = PoolV2(vm.parseJsonAddress(d, ".PoolV2H"));
        CoreDesk core = CoreDesk(vm.parseJsonAddress(d, ".CoreDesk"));
        Old memory old = Old(vm.parseJsonAddress(d, ".TicketDesk"), vm.parseJsonAddress(d, ".PositionDesk"), vm.parseJsonAddress(d, ".TicketBook"));
        uint256 pk = vm.envUint("PRIVATE_KEY");
        require(pool.owner() == vm.addr(pk) && core.owner() == vm.addr(pk), "the deployer must own the pool and CoreDesk");

        vm.startBroadcast(pk);
        (TicketDesk tickets, TicketBook book, PositionDesk positions) =
            _deploy(vm.addr(pk), pool, MarketRegistry(vm.parseJsonAddress(d, ".MarketRegistry")), RefReader(vm.parseJsonAddress(d, ".RefReader")), core);
        // the old desks leave: no pool access, no hedging
        pool.setModule(old.tickets, false);
        pool.setModule(old.positions, false);
        core.setPool(old.tickets, false);
        vm.stopBroadcast();

        vm.writeJson(vm.toString(address(tickets)), path, ".TicketDesk");
        vm.writeJson(vm.toString(address(book)), path, ".TicketBook");
        vm.writeJson(vm.toString(address(positions)), path, ".PositionDesk");
        console.log("TicketDesk", address(tickets), "replaces", old.tickets);
        console.log("TicketBook", address(book), "replaces", old.book);
        console.log("PositionDesk", address(positions), "replaces", old.positions);
    }

    function _deploy(address me, PoolV2 pool, MarketRegistry registry, RefReader ref, CoreDesk core)
        private
        returns (TicketDesk tickets, TicketBook book, PositionDesk positions)
    {
        book = new TicketBook(me, registry, ref);
        tickets = new TicketDesk(
            me,
            pool,
            ref,
            book,
            core,
            TicketDesk.Verifiers(
                IProofVerifier(address(new TicketOrderHonkH())), IProofVerifier(address(new TicketClearV2HonkH())), IProofVerifier(address(new TicketReclaimHonkH()))
            )
        );
        positions = new PositionDesk(tickets, IProofVerifier(address(new TicketClaimHonkH())), IProofVerifier(address(new TicketMarginHonkH())));
        tickets.setPositions(address(positions));
        tickets.setScheduler(me, true);
        tickets.setFundingKeeper(me);
        book.setFundingSource(IFundingSource(address(tickets)));
        pool.setModule(address(tickets), true);
        pool.setModule(address(positions), true);
        core.setPool(address(tickets), true);
    }
}

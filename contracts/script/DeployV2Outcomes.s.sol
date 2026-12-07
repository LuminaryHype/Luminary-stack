// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {IProofVerifier} from "../src/Interfaces.sol";
import {CoreDesk} from "../src/v2/CoreDesk.sol";
import {OutcomeDesk} from "../src/v2/OutcomeDesk.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";
import {TicketDesk} from "../src/v2/TicketDesk.sol";
import {HonkVerifier as OutcomeClaimHonkH} from "../src/v2/verifiers-h/OutcomeClaimVerifierH.sol";
import {HonkVerifier as OutcomeCrossHonkH} from "../src/v2/verifiers-h/OutcomeCrossVerifierH.sol";
import {HonkVerifier as OutcomeOrderHonkH} from "../src/v2/verifiers-h/OutcomeOrderVerifierH.sol";
import {HonkVerifier as OutcomeReclaimHonkH} from "../src/v2/verifiers-h/OutcomeReclaimVerifierH.sol";

/// @title DeployV2Outcomes (HyperEVM mainnet, V2 Private Outcomes)
/// @notice A new OutcomeDesk (the mainnet-sound one: HyperCore float checks, toCore / toEvm, USDC-only markets) with the
/// HyperEVM builds of its verifiers (inversions batched, circuits_v2/hyper-verifiers.py), replacing the 3 Dec 2026 desk.
/// It becomes a module of the shared HyperEVM pool; the perps keeper (TicketDesk's funding keeper) is its scheduler and
/// keeper, so one keeper process runs perps and outcomes with one nonce sequence, and CoreDesk's guardian is its guardian.
/// Fee 0.10%. The old desk is no longer a module if OLD_OUTCOMES is given (never read from the manifest: forge runs a
/// script more than once). Prints the new address; the manifest and src/shielded/v2/hyperevm.ts are updated by hand.
/// Markets are listed separately (scripts/list-outcome.ts).
///   Sender: the V2 deployer (owner of the pool), as --private-key.
contract DeployV2Outcomes is Script {
    function run() external {
        string memory d = vm.readFile(string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), "-v2.json"));
        PoolV2 pool = PoolV2(vm.parseJsonAddress(d, ".PoolV2H"));
        address usdc = vm.parseJsonAddress(d, ".usdc");
        address keeper = TicketDesk(vm.parseJsonAddress(d, ".TicketDesk")).fundingKeeper();
        address guardian = CoreDesk(vm.parseJsonAddress(d, ".CoreDesk")).guardian();
        address old = vm.envOr("OLD_OUTCOMES", address(0));
        vm.startBroadcast(); // the sender: --private-key (the deployer), or --unlocked --sender on a fork for a dry run
        (, address me,) = vm.readCallers();
        require(pool.owner() == me, "the deployer must own the pool");
        require(keeper != address(0) && keeper != me, "the perps keeper must be set, and not the owner");
        require(guardian != address(0), "CoreDesk has no guardian");

        OutcomeDesk desk = new OutcomeDesk(
            me,
            pool,
            usdc,
            OutcomeDesk.Verifiers(
                IProofVerifier(address(new OutcomeOrderHonkH())),
                IProofVerifier(address(new OutcomeCrossHonkH())),
                IProofVerifier(address(new OutcomeReclaimHonkH())),
                IProofVerifier(address(new OutcomeClaimHonkH()))
            )
        );
        desk.setScheduler(keeper, true);
        desk.setRoles(guardian, keeper);
        desk.setFee(10);
        pool.setModule(address(desk), true);
        if (old != address(0) && pool.isModule(old)) pool.setModule(old, false);
        vm.stopBroadcast();

        console.log("OutcomeDesk", address(desk), "replaces", old);
        console.log("scheduler and keeper", keeper);
        console.log("guardian", guardian);
    }
}

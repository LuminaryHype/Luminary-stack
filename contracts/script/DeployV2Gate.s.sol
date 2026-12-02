// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {IScreeningGate} from "../src/Interfaces.sol";
import {ScreeningGate} from "../src/ScreeningGate.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";

/// @title DeployV2Gate (HyperEVM mainnet, the tiny run)
/// @notice V1's screening for PoolV2H: the same ScreeningGate (its blocklist, empty on V1 too), V1's operator as the
/// poster of association roots (the server screens every depositor against Chainalysis's sanctions oracle on Ethereum,
/// as for V1, and posts the root of the approved deposit labels), and an association proof required for value leaving
/// the pool. Writes the gate into deployments/999-v2.json.
///   PRIVATE_KEY: the tiny-run deployer (owner of the pool and of the gate).
contract DeployV2Gate is Script {
    address constant OPERATOR = 0x55e6c7FEb545Eb74D09178Db02827381Aed164B7; // V1's operator (plan.md): scheduler, poster, relayer

    function run() external {
        require(block.chainid == 999, "HyperEVM mainnet only");
        string memory path = string.concat(vm.projectRoot(), "/deployments/999-v2.json");
        PoolV2 pool = PoolV2(vm.parseJsonAddress(vm.readFile(path), ".PoolV2H"));
        uint256 pk = vm.envUint("PRIVATE_KEY");
        vm.startBroadcast(pk);
        ScreeningGate gate = new ScreeningGate(vm.addr(pk), OPERATOR);
        gate.setAssociationRequired(true);
        pool.setGate(IScreeningGate(address(gate)));
        vm.stopBroadcast();
        require(address(pool.gate()) == address(gate) && gate.associationRequired() && gate.poster() == OPERATOR, "gate not wired");
        vm.writeJson(vm.toString(address(gate)), path, ".ScreeningGateV2");
        console.log("ScreeningGateV2", address(gate));
    }
}

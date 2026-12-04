// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {LaneDesk} from "../src/v2/LaneDesk.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";

/// @title DeployLaneH (HyperEVM mainnet, V2 private perps stage P4)
/// @notice Replaces the HyperEVM lane desk with the current LaneDesk (a lane completes, or refunds, only into the note
/// its exit address signs: the first desk let anyone complete an attested lane into a note of their own). The new desk
/// becomes the pool's module and the old one leaves; one dedicated attester (LANE_ATTESTER, never the owner) and a $20
/// per-epoch inflow cap. The old desk never held inventory. Rewrites deployments/999-v2.json's LaneDeskH.
///   PRIVATE_KEY: the V2 deployer (owner of the pool).
contract DeployLaneH is Script {
    uint256 constant LANE_CAP = 20e6;

    function run() external {
        require(block.chainid == 999, "HyperEVM mainnet only");
        string memory path = string.concat(vm.projectRoot(), "/deployments/999-v2.json");
        string memory d = vm.readFile(path);
        PoolV2 pool = PoolV2(vm.parseJsonAddress(d, ".PoolV2H"));
        address old = vm.envAddress("OLD_LANE"); // from env, not the manifest this script rewrites (forge may run it twice)
        require(pool.isModule(old), "OLD_LANE is not a module of the pool");
        address usdc = vm.parseJsonAddress(d, ".usdc");
        uint256 pk = vm.envUint("PRIVATE_KEY");
        require(pool.owner() == vm.addr(pk), "the deployer must own the pool");
        vm.startBroadcast(pk);
        LaneDesk lane = new LaneDesk(vm.addr(pk), pool);
        pool.setModule(address(lane), true);
        pool.setModule(old, false);
        lane.setAttester(vm.envAddress("LANE_ATTESTER"), true, 1); // a dedicated attester, never the owner
        lane.setEpochCap(usdc, LANE_CAP);
        vm.stopBroadcast();
        vm.writeJson(vm.toString(address(lane)), path, ".LaneDeskH");
        console.log("LaneDeskH", address(lane), "replaces", old);
    }
}

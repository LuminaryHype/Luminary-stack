// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {LaneDesk} from "../src/v2/LaneDesk.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";

/// @title DeployLaneE (Elysium mainnet, V2 private perps stage P4)
/// @notice The Elysium side of the lane: a LaneDesk on the live V2 pool (deployments/99901-v2.json), so margin moves
/// privately between V2 on Elysium and the perps pool on HyperEVM. It becomes a module of the live pool (it spends the
/// lane-out's notes and pays completed lanes from its own inventory), with one dedicated attester (LANE_ATTESTER) and a $20
/// per-epoch inflow cap, as LaneDeskH on HyperEVM. NOT RUN until the owner approves: it changes the live pool.
///   PRIVATE_KEY: the V2 deployer (owner of the live pool).
contract DeployLaneE is Script {
    uint256 constant LANE_CAP = 20e6; // $20 an epoch, as the HyperEVM side

    function run() external {
        require(block.chainid == 99901, "Elysium mainnet only");
        string memory path = string.concat(vm.projectRoot(), "/deployments/99901-v2.json");
        string memory d = vm.readFile(path);
        require(!vm.keyExistsJson(d, ".LaneDeskE"), "LaneDeskE already deployed: not deploying a second one");
        PoolV2 pool = PoolV2(vm.parseJsonAddress(d, ".PoolV2"));
        address usdc = vm.parseJsonAddress(d, ".usdc");
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address me = vm.addr(pk);
        require(pool.owner() == me, "the deployer must own the pool");
        vm.startBroadcast(pk);
        LaneDesk lane = new LaneDesk(me, pool);
        pool.setModule(address(lane), true);
        lane.setAttester(vm.envAddress("LANE_ATTESTER"), true, 1); // a dedicated attester, never the owner
        lane.setEpochCap(usdc, LANE_CAP);
        vm.stopBroadcast();
        vm.serializeJson("m", d);
        vm.writeJson(vm.serializeAddress("m", "LaneDeskE", address(lane)), path);
        console.log("LaneDeskE", address(lane));
    }
}

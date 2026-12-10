// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {CreatorFeeSplitter} from "../src/v2/CreatorFeeSplitter.sol";

/// Deploys CreatorFeeSplitter on Elysium: LUMI's Montra creator fees are claimed to it and split 70% to operations (the V2
/// deployer, which pays the V2 keepers' gas) and 30% to the reserve (the 2-of-3 Safe). Sent by the V2 deployer.
/// forge script script/DeployCreatorFeeSplitter.s.sol --tc DeployCreatorFeeSplitter --rpc-url <elysium> [--private-key .. --broadcast]
contract DeployCreatorFeeSplitter is Script {
    address constant OPS = 0xdC2A515051491157Ab9AfE20399E4f3c1ef60a09; // V2 deployer (Elysium guardian and keeper)
    address constant SAFE = 0x6Cc54Bb49D9f26b2968A09F2019021D77381EA97; // 2-of-3 Safe

    function run() external returns (CreatorFeeSplitter s) {
        require(block.chainid == 99901, "Elysium only");
        require(SAFE.code.length != 0, "no Safe");
        vm.startBroadcast(OPS);
        s = new CreatorFeeSplitter(OPS, SAFE);
        vm.stopBroadcast();
        require(s.ops() == OPS && s.reserve() == SAFE && s.OPS_BPS() == 7_000, "read back");
        console.log("CreatorFeeSplitter", address(s));
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {PriceRelay} from "../src/PriceFeeds.sol";
import {Markets} from "./Markets.sol";

/// @title DeployRelay
/// @notice Second step of a deploy, on HyperEVM (999): PriceRelay, at the address the Elysium deployment's PriceMirror
/// already trusts (deployments/99901.json .PriceRelay, the deployer's CREATE address at RELAY_NONCE). From contracts/:
///   forge script script/DeployRelay.s.sol --rpc-url hyperevm --broadcast --slow
/// Environment: DEPLOYER_PRIVATE_KEY (the same key as Deploy.s.sol). PriceRelay has no owner and no settings.
contract DeployRelay is Script {
    function run() external {
        require(block.chainid == Markets.HYPEREVM, "DeployRelay.s.sol is for HyperEVM mainnet (999)");
        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/deployments/", vm.toString(Markets.ELYSIUM), ".json"));
        address want = vm.parseJsonAddress(json, ".PriceRelay");
        address mirror = vm.parseJsonAddress(json, ".PriceMirror");
        uint256 key = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(key);
        require(vm.computeCreateAddress(deployer, vm.getNonce(deployer)) == want, "the deployer's next HyperEVM address is not the mirror's relay");
        (address[] memory feeds,) = Markets.relayed();
        vm.broadcast(key);
        PriceRelay relay = new PriceRelay(Markets.INBOX, mirror, feeds);
        require(address(relay) == want, "PriceRelay landed elsewhere");
        console.log("PriceRelay", address(relay));
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {MarketRegistry} from "../src/v2/MarketRegistry.sol";
import {OutcomeAdmin} from "../src/v2/OutcomeAdmin.sol";
import {OutcomeDesk} from "../src/v2/OutcomeDesk.sol";

interface IOwned {
    function owner() external view returns (address);
    function transferOwnership(address) external;
    function acceptOwnership() external;
}

interface ISafeFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce) external returns (address);
    function proxyCreationCode() external pure returns (bytes memory);
}

/// @title HandOverV2 (HyperEVM 999 or Elysium 99901)
/// @notice Moves every V2 owner power off the deployer key: a TimelockController (48 hours) owns each V2 contract in
/// deployments/<chain>-v2.json, a 2-of-N Safe is its only proposer, canceller and executor, and the deployer keeps no
/// role. On HyperEVM the MarketRegistry and OutcomeDesk are owned by an OutcomeAdmin instead (itself run by the
/// timelock), whose lister (the deployer, for the daily outcome-lister task) can only list a new weekly outcome.
/// Guardians do not change: the deployer still halts at once; lifting a halt now takes the Safe and 48 hours.
/// Three HyperEVM contracts have no ownership transfer and stay with the deployer: FundingRebate (it can only move its
/// own balance into the Reserve) and the two TicketBooks (each market's grid step, set once, when a market is listed).
/// Same steps as Deploy.s.sol's hand-off: the timelock starts with no delay and the deployer as its only role holder,
/// accepts every ownership and raises its delay in one batch, then the Safe gets the roles and the deployer renounces
/// them.
///   Sender: the deployer (the current owner), as --private-key.
///   SAFE_SIGNERS  comma-separated owners of the 2-of-N Safe, as Deploy.s.sol made it: V1's signers in V1's order give
///                 V1's address on both chains. The Safe there is used if it exists (Elysium), created otherwise.
contract HandOverV2 is Script {
    address constant SAFE_FACTORY = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67; // Safe v1.4.1, as in Deploy.s.sol
    address constant SAFE_L2_SINGLETON = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address constant SAFE_FALLBACK_HANDLER = 0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99;
    uint256 constant SAFE_THRESHOLD = 2;
    uint256 public constant DELAY = 48 hours;

    struct Done {
        address safe;
        TimelockController timelock;
        OutcomeAdmin admin; // HyperEVM only
        address[] moved;
    }

    function names() public view returns (string[] memory n) {
        if (block.chainid == 99901) {
            n = new string[](4);
            (n[0], n[1], n[2], n[3]) = ("MarketRegistry", "PoolV2", "LaneDeskE", "ScreeningGate");
        } else if (block.chainid == 999) {
            n = new string[](18);
            (n[0], n[1], n[2], n[3], n[4], n[5]) = ("MarketRegistry", "OutcomeDesk", "CoreDesk", "TicketDesk", "StockCoreDesk", "StockTicketDesk");
            (n[6], n[7], n[8], n[9], n[10], n[11]) = ("LaneDeskH", "LaneDeskE", "PoolV2H", "PoolV2E", "SpotDeskH", "SpotLeg");
            (n[12], n[13], n[14], n[15], n[16], n[17]) = ("SquareDesk", "SquareVault", "Reserve", "LumiStaking", "OperatorBonds", "TierPerks");
        } else {
            revert("HyperEVM (999) or Elysium (99901) only");
        }
    }

    function run() external returns (Done memory d) {
        string memory j = vm.readFile(string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), "-v2.json"));
        string[] memory n = names();
        d.moved = new address[](n.length);
        for (uint256 i; i < n.length; i++) d.moved[i] = vm.parseJsonAddress(j, string.concat(".", n[i]));
        address me = IOwned(d.moved[0]).owner();
        for (uint256 i; i < n.length; i++) require(IOwned(d.moved[i]).owner() == me, string.concat(n[i], ": not owned by the deployer"));

        vm.startBroadcast(me);
        d.safe = _safe(vm.envAddress("SAFE_SIGNERS", ","));
        address[] memory one = new address[](1);
        one[0] = me;
        TimelockController t = new TimelockController(0, one, one, me);
        d.timelock = t;
        if (block.chainid == 999) {
            d.admin = new OutcomeAdmin(address(t), MarketRegistry(d.moved[0]), OutcomeDesk(d.moved[1]), vm.parseJsonAddress(j, ".usdc"), me);
        }

        address[] memory targets = new address[](n.length + 1);
        bytes[] memory calls = new bytes[](n.length + 1);
        for (uint256 i; i < n.length; i++) {
            bool viaAdmin = address(d.admin) != address(0) && i < 2; // HyperEVM's MarketRegistry and OutcomeDesk
            IOwned(d.moved[i]).transferOwnership(viaAdmin ? address(d.admin) : address(t));
            bytes memory accept = abi.encodeCall(IOwned.acceptOwnership, ());
            (targets[i], calls[i]) = viaAdmin
                ? (address(d.admin), abi.encodeCall(OutcomeAdmin.exec, (d.moved[i], accept)))
                : (d.moved[i], accept);
        }
        (targets[n.length], calls[n.length]) = (address(t), abi.encodeCall(TimelockController.updateDelay, (DELAY)));
        uint256[] memory values = new uint256[](n.length + 1);
        t.scheduleBatch(targets, values, calls, bytes32(0), bytes32(0), 0);
        t.executeBatch(targets, values, calls, bytes32(0), bytes32(0));

        t.grantRole(t.PROPOSER_ROLE(), d.safe);
        t.grantRole(t.CANCELLER_ROLE(), d.safe);
        t.grantRole(t.EXECUTOR_ROLE(), d.safe);
        t.renounceRole(t.PROPOSER_ROLE(), me);
        t.renounceRole(t.CANCELLER_ROLE(), me);
        t.renounceRole(t.EXECUTOR_ROLE(), me);
        t.renounceRole(t.DEFAULT_ADMIN_ROLE(), me); // the timelock stays its own admin: role changes take 48 h
        vm.stopBroadcast();

        console.log("Safe", d.safe);
        console.log("Timelock", address(t));
        if (address(d.admin) != address(0)) console.log("OutcomeAdmin", address(d.admin));
        for (uint256 i; i < n.length; i++) console.log(n[i], IOwned(d.moved[i]).owner());
    }

    function _safe(address[] memory signers) internal returns (address safe) {
        require(signers.length >= SAFE_THRESHOLD, "SAFE_SIGNERS: at least two signers");
        bytes memory setup = abi.encodeWithSignature(
            "setup(address[],uint256,address,bytes,address,address,uint256,address)",
            signers, SAFE_THRESHOLD, address(0), bytes(""), SAFE_FALLBACK_HANDLER, address(0), uint256(0), payable(address(0))
        );
        uint256 nonce = uint256(keccak256(abi.encode(signers)));
        bytes memory init = abi.encodePacked(ISafeFactory(SAFE_FACTORY).proxyCreationCode(), uint256(uint160(SAFE_L2_SINGLETON)));
        safe = vm.computeCreate2Address(keccak256(abi.encodePacked(keccak256(setup), nonce)), keccak256(init), SAFE_FACTORY);
        if (safe.code.length == 0) require(ISafeFactory(SAFE_FACTORY).createProxyWithNonce(SAFE_L2_SINGLETON, setup, nonce) == safe);
    }
}

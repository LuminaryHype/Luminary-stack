// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {CoreDesk} from "../src/v2/CoreDesk.sol";
import {MarketRegistry} from "../src/v2/MarketRegistry.sol";
import {PoolV2} from "../src/v2/PoolV2.sol";
import {PositionDesk} from "../src/v2/PositionDesk.sol";
import {RefReader} from "../src/v2/RefReader.sol";
import {IFundingSource, TicketBook} from "../src/v2/TicketBook.sol";
import {TicketDesk} from "../src/v2/TicketDesk.sol";

/// @title DeployV2Stocks (HyperEVM mainnet, tickets on stocks)
/// @notice A second perps desk for the stock perps on HyperCore's xyz dex (HIP-3, dex 1): a CoreDesk with its own
/// HyperCore account hedging on xyz, and its own TicketBook, TicketDesk and PositionDesk. Everything else is shared with
/// the crypto desk: the pool (the new desks become its modules), the market registry, the reference reader and the
/// deployed proof verifiers (stateless; a proof binds its desk through the placement context, so one set serves both).
/// The crypto desk is not touched. The stock CoreDesk takes the crypto one's keeper, guardian and limits, with its own
/// notional cap (STOCK_NOTIONAL, micro-USD, default $75), and the stock TicketDesk takes the crypto one's keeper as its
/// scheduler and funding keeper: one keeper process runs both desks. Prints the new addresses; the manifest is updated by hand.
///   PRIVATE_KEY: the V2 deployer (owner of the pool, the registry and the crypto CoreDesk).
contract DeployV2Stocks is Script {
    uint32 constant XYZ = 1;

    function run() external {
        string memory d = vm.readFile(string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), "-v2.json"));
        PoolV2 pool = PoolV2(vm.parseJsonAddress(d, ".PoolV2H"));
        TicketDesk crypto = TicketDesk(vm.parseJsonAddress(d, ".TicketDesk"));
        PositionDesk cryptoPositions = PositionDesk(vm.parseJsonAddress(d, ".PositionDesk"));
        CoreDesk cryptoCore = CoreDesk(vm.parseJsonAddress(d, ".CoreDesk"));
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address me = vm.addr(pk);
        require(pool.owner() == me, "the deployer must own the pool");

        vm.startBroadcast(pk);
        CoreDesk core = new CoreDesk(me, crypto.registry(), cryptoCore.usdc(), cryptoCore.usdcToken(), XYZ);
        core.setKeeper(cryptoCore.keeper());
        core.setGuardian(cryptoCore.guardian());
        core.setLimits(cryptoCore.slippageBps(), cryptoCore.maxLeverageX10(), cryptoCore.confirmDelay(), vm.envOr("STOCK_NOTIONAL", uint256(75e6)));

        TicketBook book = new TicketBook(me, crypto.registry(), crypto.ref());
        TicketDesk tickets = new TicketDesk(
            me, pool, crypto.ref(), book, core, TicketDesk.Verifiers(crypto.orderVerifier(), crypto.clearVerifier(), crypto.reclaimVerifier())
        );
        PositionDesk positions = new PositionDesk(tickets, cryptoPositions.claimVerifier(), cryptoPositions.marginVerifier());
        tickets.setPositions(address(positions));
        tickets.setScheduler(crypto.fundingKeeper(), true); // the perps keeper runs both desks
        tickets.setFundingKeeper(crypto.fundingKeeper());
        tickets.setMinMargin(5e6); // $5 of margin at least, as on the crypto desk
        book.setFundingSource(IFundingSource(address(tickets)));
        pool.setModule(address(tickets), true);
        pool.setModule(address(positions), true);
        core.setPool(address(tickets), true);
        vm.stopBroadcast();

        console.log("StockCoreDesk", address(core));
        console.log("StockTicketDesk", address(tickets));
        console.log("StockTicketBook", address(book));
        console.log("StockPositionDesk", address(positions));
    }
}

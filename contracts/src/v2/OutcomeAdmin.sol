// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MarketRegistry} from "./MarketRegistry.sol";
import {OutcomeDesk} from "./OutcomeDesk.sol";

/// @title OutcomeAdmin (Luminary V2, HyperEVM)
/// @notice Owner of the HyperEVM MarketRegistry and OutcomeDesk. The timelock (the Safe, 48 hours) does anything through
/// `exec`, including replacing this contract and the lister. The lister (a hot key run by a daily task) can do one thing:
/// list a new HIP-4 outcome as the next market id (401 to 499), with the fixed settings below, at most once a day, so
/// next week's question opens without waiting 48 hours. It cannot change a listed market, and the HyperCore tokens are
/// derived from the outcome, so it cannot point a market at other tokens. The guardian halts a wrong listing at once
/// (MarketRegistry.haltMarket).
contract OutcomeAdmin {
    uint32 public constant FIRST_ID = 401;
    uint32 public constant LAST_ID = 499;
    uint256 public constant LIST_GAP = 1 days;
    // the settings scripts/list-outcome.ts listed 401 and 402 with
    uint32 public constant CALL_INTERVAL = 900;
    uint16 public constant BAND_BPS = 100;
    uint32 public constant MAX_AGE = 60;
    uint8 public constant MIN_PARTICIPANTS = 2;
    uint64 public constant SHARE_WEI = 100_000;
    uint16 public constant SETTLE_FEE_BPS = 14;

    address public immutable timelock;
    MarketRegistry public immutable registry;
    OutcomeDesk public immutable desk;
    address public immutable usdc;
    address public lister;
    uint256 public lastList;

    event Listed(uint32 indexed id, uint32 indexed outcome);
    event ListerSet(address lister);

    error NotTimelock();
    error NotLister();
    error TooSoon();
    error AlreadyListed();
    error NoId();
    error BadOutcome();

    constructor(address timelock_, MarketRegistry registry_, OutcomeDesk desk_, address usdc_, address lister_) {
        timelock = timelock_;
        registry = registry_;
        desk = desk_;
        usdc = usdc_;
        lister = lister_;
        emit ListerSet(lister_);
    }

    /// Timelock only: any call as the owner of the registry and the desk (or anything else).
    function exec(address target, bytes calldata data) external returns (bytes memory ret) {
        if (msg.sender != timelock) revert NotTimelock();
        bool ok;
        (ok, ret) = target.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    function setLister(address lister_) external {
        if (msg.sender != timelock) revert NotTimelock();
        lister = lister_;
        emit ListerSet(lister_);
    }

    /// Lister only: list HIP-4 `outcome` as the next free market id. Which outcome is the lister's choice (the daily
    /// task picks HyperCore's weekly BTC question); everything else is fixed here.
    function list(uint32 outcome) external returns (uint32 id) {
        if (msg.sender != lister) revert NotLister();
        if (block.timestamp < lastList + LIST_GAP) revert TooSoon();
        if (outcome == 0) revert BadOutcome();
        lastList = block.timestamp;
        id = FIRST_ID - 1;
        uint32[] memory ids = registry.marketIds();
        for (uint256 i; i < ids.length; i++) {
            uint32 x = ids[i];
            if (x < FIRST_ID || x > LAST_ID) continue;
            if (desk.outcomes(x).outcome == outcome) revert AlreadyListed();
            if (x > id) id = x;
        }
        if (++id > LAST_ID) revert NoId();
        uint64 yes = 100_000_000 + 10 * uint64(outcome); // HyperCore's token ids for outcome side 0 and 1
        registry.setMarket(
            id,
            MarketRegistry.Market({
                kind: MarketRegistry.Kind.Outcome,
                refSource: MarketRegistry.RefSource.HyperCore,
                asset: address(uint160(0x20) << 152 | uint160(yes)),
                quote: usdc,
                feed: address(0),
                coreIndex: 0,
                unit: 1,
                bandBps: BAND_BPS,
                maxAge: MAX_AGE,
                callInterval: CALL_INTERVAL,
                maxLeverageX10: 0,
                orderCap: 0,
                callCap: 0,
                netCap: 0,
                minParticipants: MIN_PARTICIPANTS,
                listed: true
            })
        );
        desk.setOutcome(id, outcome, SHARE_WEI, SETTLE_FEE_BPS);
        desk.setCoreTokens(id, yes, yes + 1);
        emit Listed(id, outcome);
    }
}

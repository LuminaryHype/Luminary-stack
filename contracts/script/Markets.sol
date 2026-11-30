// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IInbox} from "../src/PriceFeeds.sol";

/// A market: its token on Elysium and the Chainlink feed on HyperEVM that prices it.
struct Market {
    string symbol;
    address token; // on Elysium (the canonical bridge's token for the HyperEVM asset)
    uint8 decimals;
    address chainlink; // the USD feed on HyperEVM (8 decimals, 0.5% deviation, 24 h heartbeat)
    string description;
    uint256 minLock; // smallest order lock, micro-units: holding an auction's 64 slots costs real capital
}

/// The Elysium mainnet markets Deploy.s.sol lists and PostDeployCheck.s.sol expects, and the relay's parameters.
library Markets {
    uint256 internal constant ELYSIUM = 99901;
    uint256 internal constant HYPEREVM = 999;
    /// Elysium's Inbox on HyperEVM (L1GatewayRouter 0x5D24…68c0 .inbox()), native-HYPE fees
    IInbox internal constant INBOX = IInbox(0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff);
    /// The quote token: USDC bridged from HyperEVM's Circle USDC (6 decimals)
    address internal constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    address internal constant USDC_CHAINLINK = 0xA0Adc43ce7AfE3EE7d7eac3C994E178D0620223B;
    uint256 internal constant QUOTE_MIN_LOCK = 25e6; // 25 USDC
    uint16 internal constant CAP_BPS = 500; // ±5% band around the reference
    // Chainlink's 24 h heartbeat plus an hour for the relay: a round inside it is within 0.5% of the market
    uint32 internal constant MAX_AGE = 25 hours;

    /// The listed markets, each with about $30 of minimum lock at the prices of 2026-11.
    function list() internal pure returns (Market[] memory m) {
        m = new Market[](4);
        m[0] = Market("UBTC", 0xE9C29585EAe4B9a55b02a9605AEa892B40d972E8, 8, 0x71A2017296De30F4597B36FBD90b7e8Ec6E97A82, "BTC / USD", 1_000); // 0.001 BTC (the circuits' smallest order)
        m[1] = Market("UETH", 0x7A66A75fe41Bc26867C17fe1bc7D1C076EBd4eCd, 18, 0x017151e74fB3a393673B5B5149F53578c0Fa55B0, "ETH / USD", 20_000); // 0.02 ETH
        m[2] = Market("USOL", 0xd78eC40Ac7412069cA0f223413c7E5E1d18f4315, 9, 0x20935EE640be2F556E6f45F7C9092364C464224D, "SOL / USD", 500_000); // 0.5 SOL
        m[3] = Market("WHYPE", 0xbA876237B0F021A6c6D852d6c26E107997cC5E81, 18, 0xa5a72eF19F82A579431186402425593a559ed352, "HYPE / USD", 500_000); // 0.5 HYPE
    }

    /// The relayed feeds, in the mirror's order: every market's, then USDC's.
    function relayed() internal pure returns (address[] memory feeds, string[] memory descriptions) {
        Market[] memory m = list();
        feeds = new address[](m.length + 1);
        descriptions = new string[](m.length + 1);
        for (uint256 i; i < m.length; i++) (feeds[i], descriptions[i]) = (m[i].chainlink, m[i].description);
        (feeds[m.length], descriptions[m.length]) = (USDC_CHAINLINK, "USDC / USD");
    }

    /// Base units per micro-unit: the pool and the circuits count every token in millionths.
    function unitOf(uint8 decimals) internal pure returns (uint88) {
        require(decimals >= 6, "token has fewer than 6 decimals");
        return uint88(10 ** (decimals - 6));
    }
}

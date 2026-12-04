// Luminary V2 on HyperEVM mainnet (chain 999): the private perps deployment of 3 Dec 2026 (block 52,936,762). Only the
// contracts the app, the relayer and the keepers use; all of them are public on chain.
export const HYPEREVM = {
  chainId: 999,
  rpcUrl: "https://rpc.hyperliquid.xyz/evm",
  deployBlock: 52_936_762,
  PoolV2H: "0x0aD2E81aBAE1e4709aC8B557DD391aAD90bB623e",
  TicketDesk: "0x287EA48Fa01a0344181AeE46d213F615ef353F76",
  TicketBook: "0xe9fDD32a78D85936a38380fC653b5B3712B61096",
  PositionDesk: "0xeD707b8ef92A843ba7E922278EFb4ADa9a9E1D56",
  CoreDesk: "0x6824eBebbda9218cF560e9baa9796e21a7d3d177",
  MarketRegistry: "0x36712BB0b206a73531825b2389d5502d22e7E77A",
  RefReader: "0x412A6dF56cb56aB0963D3a0fc02566914E67F0a0",
  LaneDeskH: "0x58A9BdA0F31ea394790fCd8bAC9f8C4e45731C5E",
  usdc: "0xb88339CB7199b77E23DB6E890353E22632Ba630f", // Circle USDC, 6 decimals
} as const;

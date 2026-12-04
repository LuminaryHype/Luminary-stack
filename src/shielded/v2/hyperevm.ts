// Luminary V2 on HyperEVM mainnet (chain 999): the private perps deployment of 3 Dec 2026 (block 52,936,762), with the
// perps desks replaced on 4 Dec 2026 by ones using the HyperEVM verifier builds and order proofs bound to their sealed
// copies (DeployV2Perps.s.sol). Only the contracts
// the app, the relayer and the keepers use; all of them are public on chain.
export const HYPEREVM = {
  chainId: 999,
  rpcUrl: "https://rpc.hyperliquid.xyz/evm",
  deployBlock: 52_936_762,
  PoolV2H: "0x0aD2E81aBAE1e4709aC8B557DD391aAD90bB623e",
  TicketDesk: "0x3a38BD0b3CB7b63E8097c7b1193805B80F4f4D71",
  TicketBook: "0xf72d72af3d9176f398Dd3d541DB33F4AF8977Dd7",
  PositionDesk: "0xdDc5a64d4CAB2848F306565C3efB0FeF807Fb29f",
  CoreDesk: "0x6824eBebbda9218cF560e9baa9796e21a7d3d177",
  MarketRegistry: "0x36712BB0b206a73531825b2389d5502d22e7E77A",
  RefReader: "0x412A6dF56cb56aB0963D3a0fc02566914E67F0a0",
  LaneDeskH: "0xe47A85359F83719FbfB257d70FD7e99E70E23E5E", // replaced 4 Dec 2026 (DeployLaneH): exit-signed lanes, dedicated attester
  usdc: "0xb88339CB7199b77E23DB6E890353E22632Ba630f", // Circle USDC, 6 decimals
} as const;

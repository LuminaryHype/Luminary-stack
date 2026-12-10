# LUMI

LUMI ("Luminaries") is Luminary's token on Elysium (chain ID 99901). Everything below can be checked on chain; the
block numbers and transaction hashes are links to the Elysium explorer.

| | |
| --- | --- |
| Address | [`0xd564380a0e9752d25e4e8305e796a0a58d0456bf`](https://elysium.kinetiq.xyz/address/0xd564380a0e9752d25e4e8305e796a0a58d0456bf) |
| Name, symbol, decimals | Luminaries, LUMI, 18 |
| Launch | Montra launchpad ([`0x6b12…f8EC`](https://elysium.kinetiq.xyz/address/0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC)), block 14,758,978, [`0x5e5c6d73…0512`](https://elysium.kinetiq.xyz/tx/0x5e5c6d7343c23a6121e3590ea6eca176ac1d545069684a058c17785898520512) |
| Minted | 1,000,000,000 LUMI, once, at launch. A dust amount (3.8 × 10⁻¹⁵ LUMI) was burned in the same transaction, so `totalSupply()` reads 999,999,999.999999999999996174 |

## The contract

- The token is an EIP-1167 minimal proxy to the implementation
  [`0x10b0292fb853966d3039d80bbef98b1a9507f55f`](https://elysium.kinetiq.xyz/address/0x10b0292fb853966d3039d80bbef98b1a9507f55f).
  A minimal proxy's target is fixed in its bytecode, so the token cannot be upgraded.
- The implementation has no mint, owner, pause or blacklist function (checked by its function selectors). Holders
  can burn their own tokens.

## Burns

Sent to the dead address `0x000000000000000000000000000000000000dEaD`, all three by the team from one team wallet (each transaction is linked):

| Block | LUMI | Transaction |
| --- | ---: | --- |
| 14,760,380 | 30,000,000 | [`0x7410df03…6526`](https://elysium.kinetiq.xyz/tx/0x7410df039e2269bf2e3280e915f1517e7b455100c7cc7bce3ba2ec49f2586526) |
| 14,764,443 | 10,066,250 | [`0x80edb087…501e`](https://elysium.kinetiq.xyz/tx/0x80edb0879dfc7c5d591ab91a4f3f5bd4292ba9401841ca38beeda9178c8e501e) |
| 14,803,259 | 10,401,200 | [`0xb9b814e4…cecf3`](https://elysium.kinetiq.xyz/tx/0xb9b814e42d04802b9d78ce05ebf20920fc65ac59efdd5116f97fffed868cecf3) |
| **Total** | **50,467,450** | the dead address holds exactly this |

Tokens at the dead address still count in `totalSupply()`; nobody can move them.

## What LUMI does today

- **Advisory votes** at [useluminaries.com/vote](https://useluminaries.com/vote): each vote is signed in the wallet and
  weighed by the wallet's LUMI at a fixed snapshot block. Votes advise the team; the Safe and its 48-hour timelock still
  make every protocol change.
- **Alerts for LUMI holders** in the terminal: settlement notifications offered to wallets holding LUMI. The balance is
  checked in the browser, so this is a convenience, not a protocol feature.

## What LUMI does not do

- It has **no role in the protocol's contracts yet**: no fees are paid in it or shared with holders, and it earns
  nothing for being held. Orders, exits and every protocol function are the same for everyone, holders or not.
- **Planned, not live:** a LUMI bond for members of the threshold committee (when the committee is switched on).

## Creator fees

Montra charges a fee on every LUMI trade on its pool and pays a share of it, in HYPE, to whoever launched the token:
the team. Each claim is a `0x8e516b1b` event from the launchpad naming the pool and the recipient, so anyone can add
them up. From launch to Elysium block 21,264,343 (10 Dec 2026), the team claimed **278.63 HYPE in 51 claims**.

They were team income, and this is where they went:

| | HYPE |
| --- | ---: |
| Swapped to USDC and moved off Elysium | about 242 |
| Spent buying LUMI on Montra | about 22 |
| Other on-chain use (DeFi, transfers, gas) | about 14 |

None of it was user funds: no deposit, order or exit pays this fee, and Luminary's own contracts never held it.

**From now on:** creator fees are claimed to `CreatorFeeSplitter` at [`0x9f37FD569ef72AA136fE8d8E4d574AC9f0A10DEf`](https://elysium.kinetiq.xyz/address/0x9f37FD569ef72AA136fE8d8E4d574AC9f0A10DEf) (`contracts/src/v2/CreatorFeeSplitter.sol`), a
contract with no owner that splits everything it receives, fixed forever: 70% to operations (the V2 deployer
`0xdC2A…0a09`, which pays the V2 keepers' gas) and 30% to the reserve (the 2-of-3 Safe `0x6Cc5…EA97`). Every fee it
receives and every split is an event on it, so its explorer page is the receipt book. Deployed at block 21,453,167
(10 Dec 2026); its code was read back and matches the source, with both addresses fixed in it.

## Allocation and team wallets

There is no vesting and no reserved allocation: no tokens are locked, scheduled or set aside for the team, investors or
a treasury. The wallets the team uses to test the protocol are listed on [useluminaries.com/stats](https://useluminaries.com/stats) and are never
counted as outside use.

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

Sent to the dead address `0x000000000000000000000000000000000000dEaD`, all from
[`0xd261…f6aa`](https://elysium.kinetiq.xyz/address/0xd261181f93f87716d8c6c73b736dd60c12a2f6aa):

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

## Allocation and team wallets

To be published by the team: the allocation, any vesting, and which wallets the team holds LUMI in. The wallets the
team uses to test the protocol are listed on [useluminaries.com/stats](https://useluminaries.com/stats) and are never
counted as outside use.

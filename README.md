<div align="center">

<picture>
  <source srcset=".github/assets/banner.webp" type="image/webp" />
  <img src=".github/assets/banner.gif" alt="Luminary: sealed-bid call auctions for crypto assets on Elysium" width="100%" />
</picture>

<br />

[![CI](https://github.com/LuminaryHype/Luminary-stack/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/LuminaryHype/Luminary-stack/actions/workflows/ci.yml)
[![Network](https://img.shields.io/badge/network-Elysium%20·%2099901-0b0f12?labelColor=07090b&color=ff4c21)](https://elysium.kinetiq.xyz/explorer)
[![Solidity](https://img.shields.io/badge/solidity-0.8.28-0b0f12?labelColor=07090b&color=5aa9ff)](contracts/foundry.toml)
[![Noir](https://img.shields.io/badge/noir-1.0.0--beta.22-0b0f12?labelColor=07090b&color=5aa9ff)](circuits)
[![Contract coverage](https://img.shields.io/badge/contract%20coverage-98.6%25-0b0f12?labelColor=07090b&color=3fb950)](#testing-and-verification)
[![Mutation score](https://img.shields.io/badge/mutation%20score-90.4%25-0b0f12?labelColor=07090b&color=3fb950)](#testing-and-verification)
[![License: MIT](https://img.shields.io/badge/license-MIT-0b0f12?labelColor=07090b&color=9caab2)](LICENSE)

**[App](https://useluminaries.com)** · **[V2 (live)](https://useluminaries.com/v2)** · **[Docs](https://useluminaries.com/docs)** · **[X](https://x.com/LuminariesHL)** · **[How it works](#how-it-works)** · **[Deployments](#deployments)** · **[Security model](#security-model)** · **[Build & test](#build-and-test)**

</div>

---

## Overview

<img align="right" width="132" src=".github/assets/logo.png" alt="Luminary logo" />

Luminary is a venue for **sealed-bid, uniform-price call auctions** of crypto assets on Elysium, Kinetiq's Arbitrum
Orbit L2 that settles to Hyperliquid's HyperEVM. Balances, orders and fills live in a **shielded note pool**, so what a
participant holds and bids stays hidden from other traders and the public, while every clearing result is public and
verified on chain.

- **Sealed orders.** An order is encrypted in the browser and proven valid with a zero-knowledge proof before it rests
  in an auction. Other traders never see the book; orders open from a 2-of-3
  committee's partials, but the team holds all three shares today, so it can read them (see [Security model](#security-model)).
- **One clearing price.** At the call, every crossable order fills at a single price `p*` that maximizes volume inside
  a band around the Chainlink reference. The contract checks the clearing with an `AuctionClearProof` without ever
  seeing an order.
- **Public prints.** Each settlement writes its price and volume to a public tape in the same transaction.
- **Always an exit.** Cancels, reclaims and the `ragequit` (a depositor's own value back to their own address) need
  nothing from the operator, the owner or a pause.

Markets: **UBTC, UETH, USOL, WHYPE** (canonical-bridge tokens of the HyperEVM assets), quoted in **USDC** (bridged
from HyperEVM). Auctions call every day, weekends included, at **00:00**, **08:00** and **16:00 UTC**, plus two-party
**RFQ blocks** that cross whole at the reference.

**V2 is live:** private spot on a new shielded pool with hourly sealed calls, at
[useluminaries.com/v2](https://useluminaries.com/v2), and private BTC and ETH perps (up to 2x, hedged on HyperCore) at
[useluminaries.com/v2/perps](https://useluminaries.com/v2/perps). See [V2](#v2).

## How it works

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant SDK as Browser SDK
    participant Pool as AuctionPool
    participant Feed as Chainlink (mirrored)
    participant Op as Operator
    Op->>Feed: Relay the latest rounds from HyperEVM before the call
    User->>SDK: Place order (side, size, limit)
    SDK->>SDK: Seal the order, prove OrderValidity (Noir / UltraHonk)
    SDK->>Pool: placeOrder(commitment, proof, sealed order)
    Note over Pool: Collecting: only commitments are visible
    Op->>Pool: pin(id) at the call time
    Pool->>Feed: latestRoundData (asset and quote)
    Note over Pool: Reference and band fixed on chain
    Op->>Op: Open sealed orders, clear at one p*, prove AuctionClear
    Op->>Pool: settleAuction(clearing, proof, sealed results)
    Pool-->>User: Fill, refund and fee notes (readable only by their owners)
    Pool-->>Pool: Print (p*, volume) to the public tape
```

Every state change is backed by a proof checked against a bb-generated UltraHonk verifier:

| Circuit | Proves |
| --- | --- |
| `deposit` | the queued note holds exactly the asset and amount the pool received |
| `tree_update` | a batch of notes was appended to the Merkle root (no Poseidon on chain) |
| `transact` | up to two notes become two notes, releasing an amount to a recipient and a fee to a relayer |
| `order_validity` | an order locks part of a note the sender owns, above the market minimum, with valid terms |
| `auction_clear` | 64 orders cleared at one `p*` inside the band, volume maximized, every output correct |
| `reclaim` | an order's owner takes the lock back (cancel, voided auction or left-out order) |
| `rfq_cross` | a two-party block crossed whole at the reference, or both sides refunded |

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser"]
        SDK["Shielded SDK<br/>keys · notes · proofs in a web worker"]
    end
    subgraph Operator["Operator (serverless workers)"]
        W["Scheduler · pin · clear and prove · settle<br/>relayer · indexer · screening · alerts"]
        DB[("Postgres<br/>public chain mirror")]
    end
    subgraph Chain["Elysium · 99901"]
        P["AuctionPool"]
        D["RfqDesk"]
        G["ScreeningGate"]
        R["PrintRegistry"]
        V["7 UltraHonk verifiers"]
        M["PriceMirror<br/>mirrored Chainlink feeds"]
        TL["Timelock · 48 h"]
        S["Safe · 2-of-3"]
    end
    subgraph Hyper["HyperEVM · 999"]
        RL["PriceRelay"]
        CL["Chainlink feeds"]
    end
    SDK -- "proofs, sealed orders" --> P
    SDK -- "relayed calls" --> W
    W -- "pin, settle, advance tree" --> P
    W <--> DB
    P --> V
    P --> R
    P -- "reference prices" --> M
    W -- "relay()" --> RL
    RL -- "reads" --> CL
    RL -- "retryable ticket" --> M
    D --> P
    P --> G
    S -- "proposes" --> TL
    TL -- "owns" --> P
    TL -- "owns" --> G
```

| Layer | Stack |
| --- | --- |
| Contracts | Solidity 0.8.28 (Foundry), no proxies, no `delegatecall`, transient-storage reentrancy lock |
| Circuits | Noir 1.0.0-beta.22, UltraHonk (Barretenberg), keccak transcript for the EVM verifiers |
| Client | TypeScript SDK, proofs generated in the browser with `noir_js` and `bb.js` |
| Operator | TanStack Start API routes on serverless functions, Postgres, scheduled workers |
| Oracles | Chainlink feeds on HyperEVM (0.5% deviation, 24 h heartbeat), carried to Elysium by a permissionless `PriceRelay` → `PriceMirror` |
| Governance | Safe 2-of-3 → OpenZeppelin `TimelockController` (48 h) |

## Deployments

**Elysium mainnet (chain ID 99901)** · explorer [elysium.kinetiq.xyz](https://elysium.kinetiq.xyz/explorer) · gas in HYPE

| Contract | Address | Source |
| --- | --- | --- |
| AuctionPool | [`0xC6201e94FF6Ce6DD9a5918C493f9dE9d897Da33F`](https://elysium.kinetiq.xyz/address/0xC6201e94FF6Ce6DD9a5918C493f9dE9d897Da33F) | [Sourcify, exact](https://repo.sourcify.dev/99901/0xC6201e94FF6Ce6DD9a5918C493f9dE9d897Da33F) |
| RfqDesk | [`0xeA1C416d50a076bC69cD8B00A1346F8EFBB4057A`](https://elysium.kinetiq.xyz/address/0xeA1C416d50a076bC69cD8B00A1346F8EFBB4057A) | [Sourcify, exact](https://repo.sourcify.dev/99901/0xeA1C416d50a076bC69cD8B00A1346F8EFBB4057A) |
| ScreeningGate | [`0x354153a447b978b38c3a01E2503ad99e2796bdc5`](https://elysium.kinetiq.xyz/address/0x354153a447b978b38c3a01E2503ad99e2796bdc5) | [Sourcify, exact](https://repo.sourcify.dev/99901/0x354153a447b978b38c3a01E2503ad99e2796bdc5) |
| PrintRegistry | [`0x725721E2F9E332c0927fF6d895702E2A913f0F9F`](https://elysium.kinetiq.xyz/address/0x725721E2F9E332c0927fF6d895702E2A913f0F9F) | [Sourcify, exact](https://repo.sourcify.dev/99901/0x725721E2F9E332c0927fF6d895702E2A913f0F9F) |
| DisclosureRegistry | [`0x8d366b92FD161e8b57a046d6046A06Df6b77C2e6`](https://elysium.kinetiq.xyz/address/0x8d366b92FD161e8b57a046d6046A06Df6b77C2e6) | [Sourcify, exact](https://repo.sourcify.dev/99901/0x8d366b92FD161e8b57a046d6046A06Df6b77C2e6) |
| Owner · TimelockController (48 h) | [`0x7E52e5b210034DC3B252Faf740300A406C6eAd87`](https://elysium.kinetiq.xyz/address/0x7E52e5b210034DC3B252Faf740300A406C6eAd87) | [Sourcify, exact](https://repo.sourcify.dev/99901/0x7E52e5b210034DC3B252Faf740300A406C6eAd87) |
| Safe (2-of-3, proposer and guardian) | [`0x6Cc54Bb49D9f26b2968A09F2019021D77381EA97`](https://elysium.kinetiq.xyz/address/0x6Cc54Bb49D9f26b2968A09F2019021D77381EA97) | Safe's own proxy (not this repository's code) |
| PriceMirror (mirrored Chainlink feeds) | [`0x11FFef5BA283cC80d85a680aB992EfE3cd82D04a`](https://elysium.kinetiq.xyz/address/0x11FFef5BA283cC80d85a680aB992EfE3cd82D04a) | [Sourcify, exact](https://repo.sourcify.dev/99901/0x11FFef5BA283cC80d85a680aB992EfE3cd82D04a) |
| PriceRelay (on HyperEVM, chain 999) | `0x6C141FB723fDE136D0686B14830Edc9508A2665f` | [Sourcify, exact](https://repo.sourcify.dev/999/0x6C141FB723fDE136D0686B14830Edc9508A2665f) |
| LUMI token (Montra launch; see [TOKEN.md](TOKEN.md)) | [`0xd564380a0e9752d25e4e8305e796a0a58d0456bf`](https://elysium.kinetiq.xyz/address/0xd564380a0e9752d25e4e8305e796a0a58d0456bf) | minimal proxy, not upgradeable |

The seven UltraHonk proof verifiers, their 14 linked libraries and the five mirrored feeds are exact matches on
Sourcify too: every address is in [`contracts/deployments/99901.json`](contracts/deployments/99901.json) and the deploy
broadcast, and `https://repo.sourcify.dev/99901/<address>` shows each one's source at tag `elysium-v1`.

| Market | Token on Elysium | Decimals | Minimum lock |
| --- | --- | --- | --- |
| UBTC | [`0xE9C29585EAe4B9a55b02a9605AEa892B40d972E8`](https://elysium.kinetiq.xyz/address/0xE9C29585EAe4B9a55b02a9605AEa892B40d972E8) | 8 | 0.001 |
| UETH | [`0x7A66A75fe41Bc26867C17fe1bc7D1C076EBd4eCd`](https://elysium.kinetiq.xyz/address/0x7A66A75fe41Bc26867C17fe1bc7D1C076EBd4eCd) | 18 | 0.02 |
| USOL | [`0xd78eC40Ac7412069cA0f223413c7E5E1d18f4315`](https://elysium.kinetiq.xyz/address/0xd78eC40Ac7412069cA0f223413c7E5E1d18f4315) | 9 | 0.5 |
| WHYPE | [`0xbA876237B0F021A6c6D852d6c26E107997cC5E81`](https://elysium.kinetiq.xyz/address/0xbA876237B0F021A6c6D852d6c26E107997cC5E81) | 18 | 0.5 |
| USDC (quote, bridged) | [`0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`](https://elysium.kinetiq.xyz/address/0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65) | 6 | 25 |

The core contracts sit at the same addresses as the retired previous mainnet deployment because the same
deployer key and nonces were used; on Elysium they are a new deployment. The full manifest, including the mirrored
feeds, is [`contracts/deployments/99901.json`](contracts/deployments/99901.json). `script/PostDeployCheck.s.sol`
verifies, read-only, that the live bytecode is this build and that ownership, roles, markets, price feeds and
screening are configured as intended; `--sig "runRelay()"` checks the relay side on HyperEVM.

**Live build.** [`/api/status`](https://useluminaries.com/api/status) reports the commit the app was built from, the
public commit of this repository published from it (`publicCommit`; each mirror commit names its source commit) and
the contracts' tag. `node scripts/check-health.mjs <sha>` fails when the live app serves another commit or a
scheduled job reports an error.

**Public metrics.** [useluminaries.com/stats](https://useluminaries.com/stats) counts deposits (team and outside
wallets apart), orders, settled and voided auctions, prints, RFQ blocks and withdrawals in your browser, straight
from Elysium's public RPC, and prints the `eth_getLogs` filter it uses so anyone can re-run it.

## Security model

| | |
| --- | --- |
| **Custody** | Funds are notes in the pool; every movement is a proof. No role can move a user's notes or mint notes. |
| **Governance** | A 2-of-3 Safe controls a 48-hour timelock that owns the pool and the gate. Every owner action is public 48 hours before it can run. The deployer holds no role. |
| **Emergency stop** | The Safe, as guardian, can pause deposits or halt a market immediately. Only the timelock can resume either. Exits stay open. |
| **Prices** | Chainlink's feeds on HyperEVM reach Elysium through a permissionless relay; the mirror accepts only the relay's bridge messages and never rolls a round back. The pool reads the mirrored round at the call and voids an auction whose round is older than 25 hours. The operator runs the relay but cannot set a price. |
| **Screening** | Withdrawals and orders prove their deposit is in a screened association set (sanctions list and blocklist). A depositor left out can always ragequit. |
| **Order privacy** | Orders are sealed to a 2-of-3 threshold committee; members verify every request on chain and decrypt only after an auction is pinned. **All three shares are held by the team today**, so the team can read orders before the call, until independent members hold them after a fresh key ceremony. |
| **Monitoring** | Alerts on every timelock, Safe and admin event, large outflows, voided auctions, operator gas on both chains and stalled workers. |

Every privileged role, each accepted risk and the incident runbook are in [SECURITY.md](SECURITY.md).

> [!IMPORTANT]
> Luminary has no external security audit. Interact only with amounts you can afford to lose, and only where you are
> eligible: the service is intended for non-US participants in permitted jurisdictions.

## Repository layout

```text
contracts/          Foundry project: pool, desk, gate, registries, price relay and mirror, verifiers, deploy and checks
circuits/           Noir workspace: deposit, tree_update, transact, order_validity, reclaim, auction_clear, rfq_cross
src/shielded/       Browser SDK: keys, sealing, ledger rebuild, proving, orders, RFQ
src/server/         Operator workers: scheduling, price relay, clearing, settlement, relayer, indexer, screening, alerts
src/routes/api/     Public API and worker endpoints
supabase/           Database schema and SQL functions (public chain mirror, auctions, prints)
test/               End-to-end suite on a local chain and the coverage runner
scripts/            Committee member client, verifier generation, migrations, coverage
```

## Build and test

**Prerequisites:** [Bun](https://bun.sh) 1.3.13, Node.js 24, [Foundry](https://getfoundry.sh) v1.5.1,
[Noir](https://noir-lang.org) 1.0.0-beta.22.

```bash
git clone https://github.com/LuminaryHype/Luminary-stack.git && cd Luminary-stack

# app and server: frozen install with install scripts disabled, then checks and type check
bun install --frozen-lockfile --ignore-scripts
bun run check
bunx tsc --noEmit

# contracts
cd contracts
git clone --depth 1 --branch v1.16.2 https://github.com/foundry-rs/forge-std lib/forge-std
git clone --depth 1 --branch v5.7.0 https://github.com/OpenZeppelin/openzeppelin-contracts lib/openzeppelin-contracts
forge test
FORK_RPC_URL=https://rpc.elysium.kinetiq.xyz RELAY_FORK_RPC_URL=https://rpc.hyperliquid.xyz/evm \
  forge test --match-contract ForkTest
cd ..

# end-to-end on a local chain, with the off-chain coverage report
bun scripts/coverage.ts

# circuits
cd circuits && nargo test --workspace
```

## Testing and verification

| Check | Result |
| --- | --- |
| Contract tests (Foundry) | 94 tests: 89 local, plus 5 fork tests that run against mainnet when `FORK_RPC_URL` (Elysium) and `RELAY_FORK_RPC_URL` (HyperEVM) are set |
| Live deployment | `script/PostDeployCheck.s.sol`, read-only against Elysium (bytecode, owners, wiring, markets, feeds, fees); dated readback in [`contracts/deployments/99901-readback.txt`](contracts/deployments/99901-readback.txt), deploy tag `elysium-v1` |
| Stateful invariants | 4 invariants × 128,000 calls: conservation, single spend, slot consistency |
| Contract line coverage | 98.6% (97.8% of functions), local tests |
| Mutation testing (Gambit) | 90.4% of 893 mutants killed (pool, desk, gate, registries; `PriceFeeds.sol` not yet included) |
| Symbolic checks (Halmos) | 7 properties proven for every input |
| Circuit tests (nargo) | 53 tests, including failure cases for every constraint |
| End-to-end (local chain) | 21 app tests: deposits, sealed orders, settlement, RFQ, withdrawals, ragequit, screening, committee, alerts |
| Off-chain line coverage | 95.2% of the SDK, workers and API |

Every push runs the tests, circuits, end-to-end suite and coverage in CI, together with Slither, Semgrep and a gitleaks
secret scan; every Action is pinned to a commit. The Halmos checks and mutation testing are run locally (results above).

## V2

V2 is a new shielded pool with typed notes, built next to the live V1 stack; V1 stays exactly as above. **Its code is
public here**, with its tests and verifiers: contracts in `contracts/src/v2`, circuits in `circuits_v2`, the app's
account and keeper in `src/shielded/v2`.

**V2 spot is live on Elysium** at [useluminaries.com/v2](https://useluminaries.com/v2): sealed calls for UBTC, UETH,
USOL and WHYPE against USDC, every hour, priced by the same mirrored Chainlink feeds as V1, screened by its own
ScreeningGate exactly as V1, with very low caps while it is new (about $100 an order, $500 a call).

**Using it.** Connect a wallet on Elysium and sign once (the same message as V1, so it is the same private identity).
Deposit USDC or a market's token into the shielded pool; screening admits a deposit within a minute or two. Place a
sealed buy or sell with a limit in the market's collecting call. At the full hour the keeper pins the call, opens the
sealed orders, clears them at one price within 5% of the Chainlink reference, proves the clearing and settles it in one
transaction; each fill comes back to its owner as a private note. A call needs at least two orders, or it closes empty
and the lock is reclaimed. Withdraw to the wallet you unlocked with, or send privately to another shielded address.

| | V1 | V2 spot |
| --- | --- | --- |
| Calls | 00:00, 08:00, 16:00 UTC, plus RFQ blocks | every hour, per market |
| Notes | one kind | typed notes (asset, margin, position, ticket, Square, outcome); spot uses asset notes |
| Orders per call | one proof per auction | up to 192, settled in 64-order shards, one transaction |
| Who can open a sealed order before the call | the 2-of-3 committee (all three shares held by the team today) | the operator's key (held by the team) |
| Screening | ScreeningGate + association set | the same, with its own gate |
| Proofs | made in the browser | made in the browser (deposit, order, withdrawal); the keeper proves the clearing |
| Who sends the transaction | your wallet, or a relayer for orders (the wallet stays unlinked) | the Luminary relayer for transfers, withdrawals, orders and reclaims, free (Luminary pays the gas); your wallet only deposits |
| Sealing | ECIES (secp256k1) | **post-quantum**: orders hybrid-sealed (ECIES + ML-KEM-768, FIPS 203); each order's results under its own AES-256 key; payments to V2 addresses hybrid-sealed too |
| Caps | per market | about $100 an order, $500 a call |

**Who controls V2 today.** V1's contracts are owned by a 48-hour timelock; V2's PoolV2, MarketRegistry and
ScreeningGate are owned by **a single team key with no delay**. That key can change caps, fees and markets, pause
entries, set the screening gate and register modules, and a registered module can move funds out of the pool, so V2's
funds currently rely on that key: that is why its caps are very low. V2 orders are sealed to one operator key held by
the team (not a 2-of-3 committee). The pool keeps the `ragequit` exit (a deposit back to its depositor, needing nothing
from the team); the V2 page has no button for it yet.

**Private sending** (`src/server/luminary/v2/relay.ts`): the V2 app sends transfers, withdrawals, orders and order
reclaims through Luminary's relayer, which pays the gas, so a user's wallet appears on chain only when it deposits.
None of these calls depends on who sends it, and they carry no relayer fee, so the proof binds no relayer and the
relayer can only forward it: it simulates each call first, sends it once (the same call again returns its first
transaction), and keeps to a daily budget. Users can switch it off and send from their wallet.

**Post-quantum encrypted backup** (`src/shielded/v2/backup.ts`): a V2 account's notes and orders in one file, sealed
with V2's hybrid post-quantum seal (ECIES and ML-KEM-768) to the account's own keys, which come back from the same wallet
signature. Safe to keep anywhere; only that account opens it, on any device, and every note in it is checked against the
chain (in the pool? spent since?) with no Luminary server involved. Checked on a local chain with real proofs
(`scripts/backup.check.ts`).

**Payment requests** (`src/shielded/v2/paylink.ts`): a link (and QR code) that asks for an amount in USDC, with an
optional note, to the requester's shielded address: `/v2#send=lm…&amount=25&memo=…`. Opening it shows the request;
the payer checks the whole address and the amount before anything is filled in, then sends it privately (through the
relayer by default). The amount and note sit in the link's fragment, so they never reach a server and never go on
chain; a malformed amount is dropped, never guessed.

**Post-quantum sealing** (`src/shielded/v2/pq.ts`): sealed orders are encrypted with an elliptic-curve exchange *and*
ML-KEM-768, so data recorded on chain today stays sealed against a future quantum computer ("harvest now, decrypt
later"); fills, refunds and transfer change come back under 256-bit symmetric keys. **Post-quantum addresses**: a V2
address carries a fingerprint (keccak256) of its owner's ML-KEM key, fetched from a directory (`/api/v2/pqkey`) and
checked against it, so payments to it are sealed with both locks; the directory can withhold a key (the payment stops)
but never swap one. Older addresses still work, classically. Not post-quantum yet: the zero-knowledge proofs and
wallet signatures.

| V2 contract (Elysium, 99901) | Address | Source |
| --- | --- | --- |
| PoolV2 | [`0x8B474488993310fF56dB55690Df6Ec8E636C57B5`](https://elysium.kinetiq.xyz/address/0x8B474488993310fF56dB55690Df6Ec8E636C57B5) | [Sourcify, match](https://repo.sourcify.dev/99901/0x8B474488993310fF56dB55690Df6Ec8E636C57B5) |
| MarketRegistry | [`0xe9722C1319F45a70032114d5601904860eA05572`](https://elysium.kinetiq.xyz/address/0xe9722C1319F45a70032114d5601904860eA05572) | [Sourcify, match](https://repo.sourcify.dev/99901/0xe9722C1319F45a70032114d5601904860eA05572) |
| ScreeningGate (V2) | [`0x795befE4963421F419956682b08D2479ed49EeF8`](https://elysium.kinetiq.xyz/address/0x795befE4963421F419956682b08D2479ed49EeF8) | [Sourcify, match](https://repo.sourcify.dev/99901/0x795befE4963421F419956682b08D2479ed49EeF8) |

Every V2 contract on Elysium, its six proof verifiers and their libraries included, is verified on Sourcify (a
bytecode match of this repository's source).

### V2 cards

**Prepaid Visa and Mastercard cards, bought and topped up from the V2 shielded balance**, at
[useluminaries.com/v2/cards](https://useluminaries.com/v2/cards). Nothing on chain links a card to the wallet that funded
the pool.

- **Your cards key.** The same signature that opens V2 derives a card key from the account's spending secret. Every
  request to the card service is signed by it (method, path, time and body), so the service knows which cards are
  yours without ever learning your wallet.
- **Paying privately.** Buying a card or topping one up, your device proves a private V2 payment of USDC to the
  Luminary card treasury (a shielded account) and hands the transaction to the card service instead of sending it. The
  service opens the payment, checks it pays the treasury exactly the price or amount asked, and sends it from its own
  relayer wallet: your wallet never appears, and the payment carries no fee. Once it is mined, the card is issued or
  topped up by the card issuer.
- **Never lost, never twice.** Every card and top-up is recorded by its reference, which is also the issuer's
  idempotency key. A payment backs one card or top-up only; an outcome that is not clear is checked again, never resent;
  if the issuer refuses after you paid, it is retried until it goes through. A background job completes them even if
  you close the page.
- **Using the card.** The number, expiry and CVV appear on your screen for one minute, after your wallet signs again
  and with a request that works once; they are never stored or logged by Luminary. Online payments that ask for a 3-D
  Secure code: the code is shown on the card's page.
- **Freeze and cash out.** A card can be frozen and unfrozen in one click (its balance stays). Cash out returns a card's
  unused balance to the card account (no fee), then the card treasury pays it privately to the owner's V2 address,
  sent by the relayer; each payout records the notes it spends before it is sent, so it is never paid twice.
- **Gift a card by link.** A card can be given away as a link: its secret lives only in the link's fragment and the
  server keeps only its hash. Whoever opens it sees the card's details and balance, can freeze it and spend it, and is
  never told who sent it; the sender can take an unopened gift back, and once it is opened the sender is no longer
  recorded against the card.
- **Post-quantum card details.** A card's number, expiry and CVV (and its verification codes) are sealed to keys the
  browser makes for that one request, a secp256k1 key and an ML-KEM-768 key combined as in V2's post-quantum orders: only
  that tab can open them, so a recording of the traffic stays unreadable even to a future quantum computer. A reveal
  without those keys is refused.
- **Post-quantum signed card requests.** Every card request is signed twice over the same message: by the account's
  secp256k1 card key and by an ML-DSA-65 key (FIPS 204), both derived from the account's spending secret (the ML-DSA key
  independently of the card key, so recovering the card key does not give it). The server checks both and pins each
  account's ML-DSA key the first time it sees it, so forging a card action would need breaking both schemes (or the
  wallet that derives the account); a request signed classically only is refused.
- **Named cards.** A card can carry a private name ("Netflix", "Amazon") so its owner sees which shop has which card and
  can freeze just that one if it leaks. The name is sealed in the browser (AES-256-GCM, padded so its length does not
  show) under a key from the account's spending secret; the server keeps only the sealed bytes and cannot read it.
  Gifting a card clears its name.
- **Readable activity.** A card's activity shows each amount in the currency it was paid in (HK$, CA$, €, not all as $),
  the $0 authorisations shops and phone wallets run on a card as "Card check" (Passed, no amount), and the shop's name
  cleaned of the network's country codes and capitals with its country beside it; declined payments are greyed out.
  Display only, worked out from the issuer's activity list: nothing new is stored or sent.
- **Burner cards.** Any card can be put in burner mode: it freezes itself after its next purchase (the payments already
  on it are recorded when the mode is turned on; only a new, non-zero, successful or authorised payment counts, never a
  $0 card check). A background job checks every minute; what is left on the card can still be cashed out.
- **Spending caps.** Any card can carry a monthly cap in USD. Once its purchases this calendar month (UTC) reach the cap
  it freezes itself, and it unfreezes on the 1st; the same background job checks every minute, so the payment that
  crosses the cap goes through and the card freezes right after it. Payments in other currencies count at the day's
  rate (one the rate feed does not know counts as the strongest traded currency, so it is overcounted, never under;
  while the feed is down, a card that paid in another currency this month waits for it). The cap records when it froze a card and
  never claims one that was already frozen, so it never unfreezes one its owner froze by hand, nor a used burner; at a
  new month it unfreezes only a card under its cap. Each capped card is checked in turn, every one within a few minutes.
- **Low-balance alerts.** A card can carry a low-balance alert: once its balance, with any top-up already on its way, is
  under the chosen amount, the cards page marks it and says so above the cards, so it can be topped up before a payment
  is declined. The amounts are kept in the browser's local storage only, sealed per account (AES-256-GCM, padded) under
  a key from the account's post-quantum seed, as card names are, all under one fixed storage key: it shows no card id,
  amount or account. Saving drops alerts for cards gifted away or used as burners; the server never receives them.
- **Statements.** Any month of a card's activity downloads as CSV (UTC dates, oldest first): what each row is, the shop's
  country, its status and currency, and the amount unsigned under Money out or Money in (none for a card check or a
  declined payment, so the columns sum to what moved). The server reads that month from the issuer for the card's owner
  only; the browser builds the file, every cell written so a shop's name never runs as a spreadsheet formula. Nothing
  new is stored.
- **Prices and limits.** A card costs $10 (online) or $20 (Apple Pay and Google Pay). Top-ups go from $5 at a time, up
  to $100 per card a day, and the issuer keeps 2.8% plus a network fee. Up to three new cards a day per account. These
  are limits on adding money, not on what a card can hold.
- **What others can see.** On chain: a payment into the pool from a relayer, nothing more. The card issuer (Izipay)
  sees each card's top-ups and purchases, and merchants see purchases, as with any card. Luminary, receiving each
  payment for the card account, can see which deposit it came from, as with any V2 note it receives. Cards are prepaid
  and held by the issuer: keep on them only what you plan to spend.

The card service is built privately for now and runs on the same server as the V2 app; its commits here are named
"V2 cards".

| Milestone | Status |
| --- | --- |
| Typed notes (asset, margin, position, ticket, Square, outcome), `PoolV2`, `MarketRegistry`, V1 → V2 migration | Built and tested |
| Sharded calls: up to 256 sealed orders in four 64-order proofs settled at one price, in one transaction | Built and tested with real proofs |
| HyperCore integration on HyperEVM: reference prices from the read precompiles, a desk that hedges every product through CoreWriter and confirms every fill by reading its position back | Built and tested |
| Capped Tickets and margin perps: sealed leveraged calls, public liquidation buckets with private sizes, remainder claims, margin changes, funding | Built and tested locally |
| Square Notes: price-squared notes, funding through a normalization factor, a 2× perp hedge through the same desk; economics simulated on two years of 5-minute prices | Built and tested with real proofs, mint and redeem in sealed calls |
| Lane between Elysium and HyperEVM: value moves between the two pools in seconds from pre-positioned inventory, each lane attested and capped per epoch | Built and tested with real proofs |
| Layered swap: routes of up to three hops (a call on Elysium, the lane, a HyperCore leg) with fresh keys per hop, outputs in standard sizes over several calls, a per-hop set-size warning | Built and tested: the route planner, and spot calls on HyperEVM whose remainder trades on HyperCore with every fill read back from the desk's own balances |
| Outcome markets (HIP-4): sealed calls on YES and NO at one price, fully collateralised (the desk splits or merges exactly the complete sets each call creates), resolution with a veto window, claims | Built and tested with real proofs |
| HIP-4 dust test (`OutcomeProbe.sol`, `scripts/hip4-probe.ts`): can a contract account split, sell, merge and settle outcome shares through CoreWriter (T1, T6, T7, T8)? Read on mainnet already: outcome shares sit at spot token 100,000,000 + encoding, readable through the balance (0x801, 10^5 wei a share) and price (0x808) precompiles | Passed on mainnet, four for four. T1 split: PASS (1 USDC a set, `wei` counts shares: 100,000 a set, about 3 s). T7 merge: PASS (fee $0.0014 a set). T6 IOC orders: PASS (orders under $10 are dropped; a 12-share buy at 0.98888 and sell at 0.91487 each filled in about 3 s, taker fee 0.14% on the sell, none charged on the buy). T8 settlement: PASS (market 60755 settled with the contract holding 2 YES + 2 NO: the shares were removed and 1.9972 USDC credited, $0.9986 a set, the same 0.14% as a merge; read back through the balance precompile and HyperCore's API). All four pass: a contract account can split, trade, merge and be paid out on HIP-4 |
| Private Outcomes, step 1: the outcome desk made mainnet-sound (`OutcomeDesk.sol`). What the HIP-4 tests proved is now in the contract: a share is 100,000 wei in action 17 and in the balance precompile, YES and NO sit at spot tokens 100,000,000 + 10 · outcome + side, a merge and a settled share keep 0.14%. A split spends the desk's USDC on HyperCore, so settle splits only when that float covers it (read first) and bridges the buyers' quote to HyperCore in the same transaction to refill it; a merge first reads that the desk holds both sides' shares there; the keeper moves USDC between HyperCore and the desk's HyperEVM buffer (toCore, toEvm), from which sellers and claims are paid. Every outcome market is quoted in USDC, and no call is taken until its share tokens are set | Built and tested: 10 outcome tests (a 70-order call with real proofs splits its sets and bridges exactly their quote; a short float refuses the split and sends nothing; a merge without both sides' shares is refused; the float moves both ways, keeper only), 185 V2 tests in all. Next: the outcome keeper (calls, proofs, settlement, resolution) with the desk quoting both sides so a lone order fills, then the page |
| Private Outcomes, step 2: the outcome keeper (`outcomeKeeper.ts`), with the desk quoting so a lone order fills. Shortly before a call that holds someone else's order, the desk's own shielded account places two sealed buys like anyone's: YES at HyperCore's YES bid and NO at 1 minus the YES ask. A lone YES buy at or above the ask fills against the desk's NO buy (each share is one complete set, split on HyperCore at settlement), a lone NO buy fills against its YES buy, and a lone sell is bought at the bid; an empty call gets no quote. The keeper schedules and pins calls, opens the sealed orders, proves the outcome_cross shards and seals each slot's result back to its owner; when the HyperCore float is short of a split it moves the gap from the buffer first (and for a merge, the sellers' quote the other way), then settles; it books the desk's own fills itself. Once HyperCore settles an outcome it proposes the result, and after the 3-day veto window moves the payout to the buffer and finalizes | Built and run end to end on a local chain with real proofs and HyperCore simulated (`scripts/outcome.check.ts`): one user alone buys 20 YES up to $0.70 with the book at $0.55 / $0.60; the desk quotes, the float top-up goes first, the buy fills at $0.60, 20 sets split from exactly the $20 bridged, the user rebuilds its notes from its sealed result, the desk holds the 20 NO, and the YES resolution pays $19.972 into the pool. Next: the Outcomes page, then the mainnet listing |
| Private Outcomes, step 3: the Outcomes page (`/v2/outcomes`) and the account's outcome calls. The page lists the desk's HIP-4 markets with the question and HyperCore's YES bid / ask, and the next call of each. An account unlocks with one signature and buys YES or NO for $10, $25 or $50 up to a max price, paid from its perps margin. The order (side and direction hidden) is sealed and proven on the device and goes through Luminary's relayer, now allowed to call the outcome desk. The account finds its own orders, fills, shares, take-backs and claims again from the chain (`syncOutcomes`), believing a fill only once the note it implies is in the pool. Shares can be sold into a later call, or claimed as margin once the market resolves. The page stays closed on the site until the outcome desk is deployed on mainnet | Built and checked on a local chain: `scripts/outcome.check.ts` now runs the user through the page's own account (buy, fill found, sell placed and taken back, claim paid into margin). On the dev server the page listed a test market, placed a 16-share YES buy for $10 with a browser proof and took it back, the $10 returned as margin. Next: redeploy the outcome desk on HyperEVM mainnet, list a market and open the page |
| Private Outcomes, step 4: ready for HyperEVM mainnet. `DeployV2Outcomes.s.sol` deploys the outcome desk with the HyperEVM builds of its four verifiers, makes it a module of the shared pool, and makes the perps keeper its scheduler and keeper (one process, one nonce sequence); the retired desk leaves the pool. `scripts/list-outcome.ts` lists a HIP-4 outcome read from Hyperliquid (USDC only, not settling within 2 hours, calls every 15 minutes). `scripts/outcome-desk-fund.ts` gives the desk's own shielded account, derived from the keeper's signature, two margin notes to quote with. The perps keeper now runs the outcome desk in the same pass: a call kept collecting for every listed outcome until 15 minutes before its question settles, the desk's quotes from HyperCore's YES book, settlement, and the resolution from Hyperliquid's `settledOutcome`. The page shows HyperCore's questions in words ("SKHX above $937.61 at 06:30 UTC, Dec 8?") | Built; the deploy ran on a fork of HyperEVM mainnet (about 45.7M gas, 0.022 HYPE) and the listing read a live outcome (62082 as market 401, YES at 0.251 / 0.302). Next: the owner deploys, lists an outcome, funds the desk account and the desk's USDC, and the page opens |
| Private Outcomes, step 5: the outcome desk is deployed on HyperEVM mainnet, at `0xC5634bD0Ab5C3752b50e8610dA795b7395A41f42`, with the HyperEVM builds of its four verifiers. It is a module of the shared pool, and the retired 3 Dec desk no longer is; the perps keeper is its scheduler and keeper, with a 0.10% fee. The app, the relayer and the server's log index now use it, and the desk's quotes are sized up to the $10 minimum buy on a cheap side, so a lone order fills at any price | Deployed (18 transactions, 34.1M gas) and read back: the desk and every verifier are this build's code (immutables, linked libraries and metadata masked), and its pool, USDC, registry and roles are the expected ones. Next: list an outcome, fund the desk's account and its USDC, restart the keeper, then open the page |
| Private Outcomes, step 6: open on the site at `/v2/outcomes`, linked in the header and footer. The first market is BTC above $47,500 at 08:00 UTC on 8 Dec (HIP-4 outcome 62201), with a call every 15 minutes until 15 minutes before it settles. The desk's own account holds two $21 margin notes, enough for its largest quote, and the desk holds $20 of USDC as its HyperCore float; tiny caps, $10 minimum buy | Open since 7 Dec 2026, about 20:00 UTC. The desk quotes a call only once it holds someone else's order, so a lone buy still fills |
| Private Outcomes and perps: no gap between calls. The keeper scheduled a market's next call only once the current one had passed and its next pass came round, so for a few minutes after each call there was nothing to order into (the page said no call was scheduled). It now keeps the next call scheduled ahead of the collecting one (`nextCallAt`), for outcomes and perps alike: still one call per interval boundary, so no more calls than before | Done, in the keeper; `settle-time.check.ts` covers `nextCallAt` |
| V2 keeper alerts (`v2/keeper-alerts.ts`, from the 5-minute alert job), covering every V2 keeper instead of perps alone. From the chains, the server checks that each perps desk (crypto, stocks) has a call scheduled ahead, that the outcome desk has one while an outcome is open, that every outcome HyperCore has settled has its result proposed, and that the spot keeper on Elysium keeps calls coming. Each problem goes to the team's Telegram once it has lasted a few minutes (10 to 30, by kind), and again when it clears, so an outage is reported even with the keeper PC off. The perps keeper now runs each desk and the outcome desk as separate steps, each with its own 10-minute limit, so one failing desk no longer stops the others. On 8 Dec the stocks step failed or hung from 00:30 UTC, and the outcome step behind it never ran, so outcomes had no call open and outcome 401's result went unproposed | Built; the checks run against mainnet and flag exactly that: outcome market 401 settled YES with no resolution proposed, and the outcome desk's newest call at 00:30 UTC. `keeper-alerts.check.ts` covers when a problem is reported |
| Private perps: a warning for orders under $10. A lone perps order already fills (since 6 Dec all four perps markets need only one order a call, and the desk takes the other side), but HyperCore takes no hedge under its $10 minimum, so a lone order below that comes back unfilled with its margin. The order form now says so under the size before the order is placed; tickets start at a $10 stake at 20x, always above it | Done, on the perps page |
| Private Outcomes: next week's BTC question listed automatically (`scripts/outcome-lister.ts`, `outcomeLister.ts`). One weekly "BTC above $X" question is kept open. Once a day a scheduled task on the keeper PC checks HyperCore, and two days before the open question settles it lists the next week's, at the strike nearest BTC's price, signed by the deployer through `list-outcome.ts`. The task holds no key between runs. The 5-minute alert job now also alerts if no listed question settles more than a day ahead, meaning the lister missed its window | Built and dry-run against mainnet: nothing is due today (BTC above $48,000 settles 14 Dec), so the first automatic listing is due on 12 Dec. `outcomeLister.check.ts` covers which question is picked |
| V2 keeper alerts: lanes too. The lane keeper, the last V2 keeper not watched, attests each lane sent between Elysium and HyperEVM on the other side. The 5-minute alert job now reads the newest 20 lanes in each direction from both desks, and alerts when one has been neither refunded nor attested for 15 minutes. That means its owner cannot complete it and the lane keeper is down. An idle lane keeper with no lanes waiting is not an outage, so it is not reported | Built; checked against mainnet (no lane sent yet in either direction, nothing flagged). `keeper-alerts.check.ts` covers which lanes count as stuck |
| V2 off the single owner key. All 22 V2 contracts on HyperEVM and Elysium are still owned by one deployer key. `HandOverV2.s.sol` hands them to the 2-of-3 Safe (V1's signers, at V1's address on both chains) behind a 48-hour timelock, so every change is proposed by the Safe and waits 48 hours. The weekly outcome listing cannot wait that long, so a new `OutcomeAdmin` owns the outcome registry and desk: the timelock can do anything through it, while the daily lister key can only list one new outcome a day, with fixed settings and HyperCore tokens derived from the outcome. Guardians still halt at once; lifting a halt now takes the Safe. Three HyperEVM contracts with no ownership transfer stay with the deployer (FundingRebate and the two TicketBooks: set-once settings only) | Live on both mainnets since 9 Dec 2026, read back on chain: Elysium timelock `0xf939…B271` owns all 4 contracts; HyperEVM timelock `0x584E…56f4` owns 16 and OutcomeAdmin `0xaCDE…89C0` the other 2; both delays are 48 hours, the Safe holds every timelock role and the deployer none. Tested first against forks of both mainnets. The 5-minute alert job reports everything queued, executed or cancelled on both V2 timelocks, any change to the Safe, and any new OutcomeAdmin lister |
| V2 emergency exit button. The pool always had `ragequit` (a deposit straight back to the wallet that made it: no screening, operator or relayer, and no pause stops it), but the page had no way to send it. The V2 page now has an Exit tab: it lists your own deposits still in the pool and sends the exit from your wallet, which pays the gas. A note someone sent you is not listed, since it could only go back to them. An exit is public: it shows which deposit the value came from, and a lane exit address is flagged because sending from your wallet links the two | Tested end to end with real proofs on a local chain: a deposit exits in full to its depositor, a recipient cannot exit the sender's deposit, and the page's button returned 15 tUSDC to the wallet. Not yet used on mainnet |
| LUMI creator fees, explained and split. Montra pays the team a creator fee in HYPE on LUMI trades: 278.63 HYPE in 51 claims up to 10 Dec 2026 (Elysium block 21,264,343), counted from the launchpad's own claim events. They were team income: about 242 HYPE swapped to USDC and moved off Elysium, about 22 spent buying LUMI, about 14 other on-chain use; none came from user funds. Future fees go to `CreatorFeeSplitter` ([`0x9f37…0DEf`](https://elysium.kinetiq.xyz/address/0x9f37FD569ef72AA136fE8d8E4d574AC9f0A10DEf)): no owner, fixed forever, 70% to operations (the V2 deployer, which pays the keepers' gas) and 30% to the 2-of-3 Safe; every fee and split is an event, so its explorer page is the receipt book. TOKEN.md and the docs have the breakdown | **Live** on Elysium since 10 Dec 2026 (block 21,453,167): ops, Safe and the 70% share read back, and its code matches the source. Unit tests (split, conservation fuzz, refusal, reentry) pass, and a fork of Elysium claimed the real pending fees to it from the launchpad and split them 70/30 |
| Tickets on stocks, stock-perps dust test (`PerpProbe.sol`, `scripts/hip3-probe.ts`): can a contract account move USDC margin to HyperCore's xyz dex (HIP-3, dex 1, where NVDA, TSLA, AAPL and GOOGL trade) and trade a stock perp through CoreWriter (S1 margin, S2 IOC buy and sell, S3 margin back)? Read on mainnet already: the precompiles index xyz perps as 10,000 · dex + index (10002 = xyz:NVDA: price, size rules, positions) and xyz margin as dex 1 of 0x80F, while orders use 100,000 + 10,000 · dex + index. The live CoreDesk orders by the read index and keeps margin on the main dex, so stocks need a second desk | S1 margin to xyz: PASS (11.5 USDC from spot to dex 1 in about 1 s). S2 IOC buy and sell of 0.076 xyz:NVDA (about $10.64) from the contract: PASS (order asset 110002, each leg filled in about 1 s, fee $0.00096 a leg, round trip $0.0012). S3 margin back: PASS |
| Tickets on stocks, the stock desk (`CoreDesk.sol` per dex, `DeployV2Stocks.s.sol`, `scripts/list-stocks.ts`): a second perps desk for stock perps. CoreDesk now takes the HyperCore dex it hedges on: it orders a perp at 100,000 + its read index on a builder dex, reads caps and leverage from that dex's margin (0x80F with the dex), moves margin between spot and the dex with sendAsset (action 13), and refuses markets of another dex. The stock desk is its own CoreDesk (dex 1, xyz), TicketBook, TicketDesk and PositionDesk; the pool, market registry, reference reader and proof verifiers are shared with the crypto desk, which is not touched. Launch markets: xyz:NVDA (203) and xyz:TSLA (204), 2x, $50 an order, $100 a call. One keeper runs both desks; the perps page gets Crypto and Stocks tabs | Built and tested (forge: 182 V2 tests, 4 new for a dex-1 desk: order asset 110002 confirmed by read-back, caps on the xyz account, a BTC market refused, margin moves; a local deploy lists NVDA and shows it on the Stocks tab). Deployed on HyperEVM mainnet (15 transactions, all wiring read back: CoreDesk on dex 1 with the crypto desk's keeper and guardian, $75 notional cap, pool modules set). xyz:NVDA (203, grid step $0.68) and xyz:TSLA (204, grid step $2.03) listed on mainnet, 2x, read back. Funded: 20 USDC sent to StockCoreDesk on HyperEVM, moved to its HyperCore account (1 USDC new-account fee) and then to the xyz dex, where it holds $19 of margin, enough for the $75 cap at 5x. The keeper runs both desks from its next restart |
| Perps keeper liveness (`v2/perps-alerts.ts`, now `v2/keeper-alerts.ts`, from the 5-minute alert job): the perps keeper runs on the team's PC and went dark unnoticed from 5 to 7 Dec. The server now reads each perps desk's newest call from the chain (crypto and stocks) and alerts once when a desk's newest call is more than 30 minutes old, and once when calls resume, so an outage is reported even when the PC itself is off. The keeper also starts at logon now, like the spot keeper | Built and checked against mainnet: it flags both desks dark today (crypto's newest call 5 Dec 01:00 UTC, none yet on stocks), which is the real state |
| LUMI: staking tiers proven privately (a perk claimed without revealing which staker), operator bonds with slashing, fee split, buy-and-burn, funding rebate, listing votes | Built and tested |
| V2 SDK: one shielded account over every note kind, each product's sealed order built exactly as its circuit checks it; the V2 app as a local preview | Built and tested |
| V2 checks in the browser: Proof Theater (an order proven step by step, what the proof says and hides, now on up to 16 threads: 3–4× faster than one), Verify it yourself for every V2 desk (each shard's inputs rebuilt from the settlement and its proof re-verified), Fairness watch (which orders a call left out; only spot calls on `PoolV2` can, the other desks prove every slot), Proof of funds for RFQ (prove you hold at least an amount without showing your balance or notes, bound to one counterparty), statements for an accountant (what you received from fills in a period, proven without listing a trade), call replay (a settled call step by step, from sealed orders to the clearing price and every fill, checked against its real settlement proofs, and any call replayed straight from the chain in its public view); and readers that do these checks on a live V2 pool, from its events and settle transactions; a liquidation and funding view (where leveraged tickets would be liquidated and how many sit there, never their sizes, and what funding each side paid); recurring orders (an order set once for the next calls, every one sealed and proven up front, placed by a keeper that cannot change or redirect them); shareable trade receipts (prove one trade as a card to post, revealing nothing else, checkable by anyone against the chain); claim links (send USDC privately as a link anyone can claim, even without an account, once); a liquidation guard (how close each of your leveraged positions is to liquidation, worked out on your device, with alerts) | Built and tested on real V2 proofs, in the local preview |
| The V2 app's core: an account read only from the chain (keys from one wallet signature; deposit, private transfer to a shielded address, withdraw), sealed spot orders placed and cancelled from it, and a keeper that runs calls on its own (schedule, pin at the call time, open the sealed orders, clear, prove, settle in one transaction, seal each fill back to its owner) | Built and tested on a local V2 chain with real proofs; the app page drives it in the browser |
| HyperCore checks on HyperEVM mainnet (a tiny test deployment) | Units confirmed live (margin and HyperEVM transfers), one USDC bridging bug found and fixed; HyperEVM's 2M-gas normal blocks cannot take a user's V2 proof (~3.9M gas), so V2 spot moved to Elysium |
| V2 spot on Elysium: pool, verifiers, screening gate, four markets, server index and association set, keeper, the app page | **Live** (very low caps); first mainnet test passed end to end |
| V2 cards: prepaid Visa and Mastercard cards bought and topped up privately from the shielded balance, card details shown once behind a fresh signature | **Live** |
| Private perps on HyperEVM: sealed BTC and ETH perps hedged on HyperCore, every user transaction sent by a big-block relayer | In progress: big blocks checked live (a 3.9M-gas transaction in 34 s); a fresh HyperEVM deployment with the fixed USDC bridge; the hedging desk's first real orders on HyperCore, a $12 BTC long opened and closed through CoreDesk, each fill accepted only after the desk read its own position back; a public hedge desk view on /v2 shows the desk's HyperCore account and every hedge order live, and checks that HyperCore holds exactly what the desk confirmed; the relayer now sends on HyperEVM too (perps orders, position changes, the lane), a real V2 proof relayed in a big block on mainnet; HyperEVM builds of the verifiers (inversions batched) verify a perps clearing proof in 8.7M gas instead of 27.2M, so a settlement fits a big block; margin moves privately between Elysium and HyperEVM over the lane, now deployed on both chains with a $10 per-epoch cap; the perps keeper (pin, hedge on HyperCore, settle, funding, liquidations) and the Perps page, both checked end to end on a local chain; two issues found in review and fixed (a lane completes only into the note its exit address signs; an order proof binds its sealed copies); BTC-PERP and ETH-PERP listed on mainnet at 2x with small launch caps (about $20 an order); our own HyperEVM log index, because the public RPC throttles log reads: the server keeps the perps contracts' logs and the keepers and the Perps page read them from it, asking the chain only for the newest blocks (and for everything if the index is unreachable). **Open since 4 Dec 2026** at [useluminaries.com/v2/perps](https://useluminaries.com/v2/perps), with small launch caps; the page shows each recent call's result (the price every order in it filled at, the number of orders, the net and its hedge on HyperCore, or that it was voided, nothing filled, with fewer than two orders), read from the ticket desk's public events, never an order's size or side, and a live countdown to each market's next call with how many sealed orders it holds of the two it needs; orders are taken back from the page (Your order): cancelled until two minutes before the call, taken back once a call is voided, and a call pinned but not settled within two hours is abandoned first, each with a ticket_reclaim proof made on the device (an open order's margin returns as a margin note, a close order's position returns unchanged); checked end to end on a local chain with real proofs (a cancel, then a voided call's open and close both taken back, a second take-back refused). The order and take-back circuits now ship with the page, each checked against the verifier TicketDesk calls on mainnet (the order circuit was missing before, so placing an order from the page failed); each open position shows its profit or loss at HyperCore's mark, refreshed every 5 seconds, from the same value TicketDesk pays at a close (funding paid and received counted, a loss never beyond the margin), and how far the mark is from its liquidation level, all computed in the browser from the position it already holds; the docs page has a perps section (/docs#perps): markets and caps, how a call prices and fills, funding, liquidation, taking orders back, and exactly what is public (each call's order count, net, hedge and price; each new position's side and liquidation bucket at settlement, and a close order's when placed, which with the call's price also tells roughly each position's leverage; never a size, a margin in dollars or an owner), what the team's perps keeper sees (every order, to clear the call) and that the page did not yet mark a liquidated position or offer its claim; now it does: a liquidated position shows as liquidated, at the price recorded, with what is left of it (its value at that price and funding), and Claim takes that back as margin with a ticket_claim proof made on the device (the circuit ships with the page, checked against PositionDesk's verifier on mainnet); checked on a local chain with real proofs (a short liquidated at its bucket's edge, $16 claimed, a second claim refused); margin changes from the page (Margin on each position): add margin from one margin note of the same deposit, which moves the liquidation level away, or take some out as a margin note within 2x at the reference and two grid steps from the liquidation level, each a ticket_margin proof made on the device and sent by the relayer to PositionDesk (the circuit ships with the page, checked against PositionDesk's verifier on mainnet); the page previews the new liquidation level, and a fresh sync finds the changed position and its margin note again from the public MarginAdjusted event (amounts in whole cents, blindings from the old position's); checked on a local chain with real proofs ($50 added, $30 taken out, a removal past the cap and an add beyond the note refused, then the changed position liquidated and claimed) and from the dev page in the browser ($10 added); a near-liquidation warning at the top of the perps account for any open position whose mark is within 5% of its liquidation level (or past it), with the mark, the level, a note that a bucket can be liquidated up to one grid step early, and Add margin (opens that position's margin controls) and Close, computed in the browser like the P&L; checked on the dev page with a local long at $60,000 and BTC moved to $31,500 (3.8% from its $30,303.03 level). On the local chain the reference price now stands in for HyperCore's mark; a History table under the positions lists each position closed (the call, its time and fill price) or liquidated with its remainder claimed, with the margin it held, what came back and the result in dollars and percent, rebuilt in the browser from the account's own sealed call results and the chain's liquidation records (nothing new stored or sent); checked on a local chain with real proofs (a close of $480 returning $520 and a liquidated short's claim both listed) and on the dev page (a long opened at $60,000 and closed at $61,000: +$2.00, +3.3%); margin in and out from the page: Deposit (wallet to Elysium margin), Move to perps, Move back (perps margin over the lane to Elysium, which was not wired before) and Withdraw (Elysium margin to the wallet, sent by the relayer); a move now waits for the lane's attestation and reads the lane from its own transaction, and one that is still waiting can be finished later from the same browser; also fixed: on mainnet the page read Elysium margin under HyperEVM's USDC address (a different token there) and did not send Elysium's screening data with a lane-out, so Move to perps could not have worked; checked on the dev page with real proofs ($20 deposited, $8 to perps, $5 back, $4 withdrawn, and a $12 move finished after a reload); limit orders, stops and take-profits on /v2/perps: a limit price on an open (enforced by the circuits already: a long fills only at or below it, a short at or above), Until filled (the page places an unfilled or voided limit order again into each call), and a stop and take-profit per position (the page watches HyperCore's mark and closes the position in the next call), all run in the browser while the page is open, with nothing new on chain or sent anywhere; checked on the dev page with real proofs (a $59,000 long unfilled at $60,000 and placed again, filled at $58,900; its $58,000 stop closed it at $57,900; a limit order in a voided call taken back and placed again); funding history: Funding on each position lists every hour of funding since it opened (the rate, the reference it was counted at, what it paid or received at its size now) and the total, worked out in the browser from the desk's public FundingAccrued events that the sync already reads, nothing new sent; checked with three accruals on a local chain (a 0.002 BTC long: -$0.012, +$0.0061, -$0.0143, $0.0202 paid in all); BTC orders fixed: the order circuit's smallest order (0.001 BTC, about $46) was above BTC-PERP's launch caps (about $20) and what the hedging desk could take ($40 at 3x on its ~$15 of HyperCore margin), so no BTC order could fill; BTC's order and net caps are now 0.0012 BTC (about $55) and the desk hedges up to $75 at 5x, set on mainnet, and the page refuses an order over the net cap (the desk would refuse its hedge and the call would be abandoned); the order form shows each market's order range in dollars under the size box (0.001 of the asset to its largest order, at the limit or the mark), in red when the size is outside it; Details on each position shows the call it opened in (linked to its public result) and when, its fill price and size, its margin and leverage at entry, and its liquidation bucket with the price the bucket is liquidated at, from the account's own sealed order and result (kept through a take-back, a margin change and a partial close), checked on a local chain with real proofs; a lone order fills: BTC-PERP and ETH-PERP now need one order in a call instead of two (set on mainnet), since the desk is the other side of whatever does not cross, so a call no longer voids for want of a second trader; a lone order's side and size are then the call's public net (never who placed it), which the page and docs now say, and one HyperCore will not hedge (under its $10 minimum) settles unfilled with its margin back; checked on a local chain with real proofs (a lone 0.01 BTC long filled whole at the reference, and a lone long the hedge did not fill returned its margin in full); Tickets mode on the order form (its default): a long or short with a fixed stake of $10, $25 or $50 as its whole margin, at the market's top leverage, as a market order, showing before it is placed the most it can lose (the stake), the price at which it ends (its liquidation bucket's edge at the mark) and the fee (none from Luminary; funding applies), with stakes a market cannot take at the current price greyed out (BTC takes a $25 ticket; ETH-PERP's order and net caps were raised on mainnet from 0.012942 to 0.02 ETH, about $29, so it takes a $10 one); a ticket is an ordinary sealed order and position, nothing new on chain; checked on the dev page ($25 at 10x on the local market: ends at about $54,600); Perps is now in the site's header and footer (it could only be reached by its address before); keeper status on /v2/perps: a market whose keeper has stopped scheduling (no call ahead, its last call more than a slot and five minutes past) shows as paused, with when its last call was and that nothing can be placed until it resumes, instead of a countdown to a call that would never run, and one whose past call is still settling twenty minutes on shows as running late, read from the desk's public events alone; checked on the dev page (paused with no keeper, back to a countdown once a call was scheduled) |
| Square and outcome markets on mainnet | Later |

Every V2 milestone ships with Noir circuit tests and Foundry tests; the commits of this repository name each step.

## Security disclosure

Please report vulnerabilities privately through **GitHub private vulnerability reporting**
(Security → Report a vulnerability). Do not open a public issue, and do not test against the live pool with funds you
do not own; `forge test` on a fork reproduces the deployment.

## License

Released under the [MIT License](LICENSE).

<br />

<div align="center">
  <img src=".github/assets/logo.png" width="44" alt="Luminary" />
  <br />
  <sub><b>Luminary</b> · Private intent. Verifiable outcomes.</sub>
</div>

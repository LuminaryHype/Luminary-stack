import { createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { CHAIN_ID, CONFIG, DEPLOYMENT, LUMI, QUOTE, addressUrl } from "@/lib/luminary-config";
import V2 from "../../contracts/deployments/99901-v2.json";
import { HYPEREVM } from "@/shielded/v2/hyperevm";

// User documentation. Every statement here must hold for the live deployments (contracts/deployments/99901.json, tag
// elysium-v1, and V2 spot: contracts/deployments/99901-v2.json) and match SECURITY.md; anything not live is labelled as such. Public material only: the public repository
// is the one link to source.

const REPO = "https://github.com/LuminaryHype/Luminary-stack";
const sourcify = (address: string, chain = CHAIN_ID) => `https://repo.sourcify.dev/${chain}/${address}`;

const SECTIONS = [
  ["overview", "Overview"],
  ["start", "Getting started"],
  ["auctions", "How a call auction works"],
  ["rfq", "RFQ blocks"],
  ["v2", "V2: private spot (live)"],
  ["cards", "V2 cards (live)"],
  ["perps", "V2 private perps (live)"],
  ["funds", "Your funds"],
  ["privacy", "What is private, what is public"],
  ["proofs", "Zero-knowledge proofs"],
  ["prices", "Prices"],
  ["screening", "Screening"],
  ["governance", "Governance and roles"],
  ["lumi", "LUMI"],
  ["risks", "Known risks"],
  ["contracts", "Contracts"],
  ["verify", "Verify it yourself"],
] as const;

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="docs-section">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

const A = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target={href.startsWith("http") ? "_blank" : undefined} rel="noreferrer">
    {children}
  </a>
);

function Docs() {
  const d = DEPLOYMENT;
  const contracts: [string, string | undefined, string][] = d
    ? [
        ["AuctionPool", d.AuctionPool, "custody of notes, orders, pinning and settlement"],
        ["RfqDesk", d.RfqDesk, "opens and settles two-party RFQ blocks"],
        ["ScreeningGate", d.ScreeningGate, "association roots and the owner's blocklist"],
        ["PrintRegistry", d.PrintRegistry, "the public tape of clearing prices and volumes"],
        ["DisclosureRegistry", d.DisclosureRegistry, "viewing grants sealed to an auditor"],
        ["PriceMirror", d.PriceMirror, "Chainlink rounds relayed from HyperEVM"],
        ["TimelockController (owner, 48 h)", d.owner, "owns the pool and the gate"],
      ]
    : [];
  return (
    <main className="landing editorial-page">
      <SiteHeader />
      <div className="section-wrap docs-page">
        <p className="eyebrow orange">DOCUMENTATION</p>
        <h1>How Luminary works.</h1>
        <p className="muted">
          Sealed-bid call auctions for crypto on Elysium. This page describes the live deployment. Where something is built but not switched on, it
          says so. The source code is public at <A href={REPO}>github.com/LuminaryHype/Luminary-stack</A>.
        </p>

        <nav className="docs-toc" aria-label="On this page">
          {SECTIONS.map(([id, title]) => (
            <a key={id} href={`#${id}`}>
              {title}
            </a>
          ))}
        </nav>

        <Section id="overview" title="Overview">
          <p>
            Luminary runs <strong>call auctions</strong>: instead of a continuous order book, orders collect until a scheduled moment (the call), then
            everything that crosses fills at <strong>one price</strong>. Orders are sealed while they wait, and every result is published and verified on
            chain with a zero-knowledge proof.
          </p>
          <ul>
            <li>
              <strong>Network:</strong> Elysium (chain ID {CHAIN_ID}), an Arbitrum Orbit chain run by Kinetiq that settles to Hyperliquid's HyperEVM. Gas
              is paid in HYPE.
            </li>
            <li>
              <strong>Markets:</strong> UBTC, UETH, USOL and WHYPE, each quoted in {QUOTE.symbol}. They are the canonical-bridge tokens of the HyperEVM
              assets; {QUOTE.symbol} is Circle USDC bridged from HyperEVM.
            </li>
            <li>
              <strong>Calls:</strong> every market calls three times a day, weekends included: 00:00, 08:00 and 16:00 UTC. Two-party RFQ blocks can
              also be opened between calls.
            </li>
          </ul>
          <p className="docs-note">
            Luminary has no external security audit. Use only amounts you can afford to lose, and only where you are eligible: the service is intended
            for non-US participants in permitted jurisdictions.
          </p>
        </Section>

        <Section id="start" title="Getting started">
          <ol>
            <li>
              <strong>Add Elysium to your wallet.</strong> The app offers to add it when you connect. To add it by hand:
              <table className="stats-table">
                <tbody>
                  <tr><th scope="row">Network name</th><td>Elysium</td></tr>
                  <tr><th scope="row">RPC URL</th><td><code>{CONFIG.rpcUrl}</code></td></tr>
                  <tr><th scope="row">Chain ID</th><td>{CHAIN_ID}</td></tr>
                  <tr><th scope="row">Currency</th><td>HYPE</td></tr>
                  <tr><th scope="row">Explorer</th><td><code>{CONFIG.explorer}</code></td></tr>
                </tbody>
              </table>
            </li>
            <li>
              <strong>Fund it on Elysium.</strong> You need HYPE for gas, plus {QUOTE.symbol} to buy or a market token to sell. Kinetiq's bridge at{" "}
              <A href="https://elysium.kinetiq.xyz/bridge">elysium.kinetiq.xyz/bridge</A> brings assets from HyperEVM. Check the token address:
              the pool accepts only the tokens listed under <a href="#contracts">Contracts</a>. Bridging from Elysium back to HyperEVM is a rollup
              withdrawal: it takes about 24 hours and is then claimed on HyperEVM.
            </li>
            <li>
              <strong>Deposit.</strong> In the app, open Treasury and add funds. A deposit creates a private note in the pool. It joins the pool's tree
              within about a minute, and screening approves it shortly after (see <a href="#screening">Screening</a>). Treasury shows each
              deposit's status: joining the pool, waiting for screening, or screened and approved. There is no deposit minimum and
              no deposit fee.
            </li>
            <li>
              <strong>Place an order</strong> in an upcoming call: side, size and an optional limit price. Your browser proves the order and seals it.
              Setting a limit protects you if the reference moves (see <a href="#prices">Prices</a>).
            </li>
          </ol>
        </Section>

        <Section id="auctions" title="How a call auction works">
          <ol>
            <li>
              <strong>Collecting.</strong> Until the call time, orders arrive sealed. Each order locks part of a note: a buy locks {QUOTE.symbol}, a sell
              locks the market token. The smallest lock per order is 25 USDC, 0.001 UBTC, 0.02 UETH, 0.5 USOL or 0.5 WHYPE. An auction holds up to 64
              orders. You can cancel before the call and get the lock back.
            </li>
            <li>
              <strong>Pin.</strong> At the call, the auction is pinned: the pool reads the reference price of the asset and of {QUOTE.symbol} from the
              mirrored Chainlink feeds and fixes a band of ±5% around the reference. Anyone can pin.
            </li>
            <li>
              <strong>Clear.</strong> The clearing price p* is the price inside the band that maximizes the crossed volume. Orders strictly better than
              p* fill first; orders at p* share what is left pro rata. Everything that fills, fills at p*.
            </li>
            <li>
              <strong>Settle.</strong> The settlement transaction carries an <code>auction_clear</code> proof that the clearing is correct, creates your
              fill, refund and fee notes, and writes the print (p*, volume) to the public tape, all at once.
            </li>
          </ol>
          <ul>
            <li>
              <strong>Fee:</strong> 0.05% (5 basis points) of the traded value, taken at settlement. The contract caps it at 1%.
            </li>
            <li>
              <strong>Rolling:</strong> an order can ask to roll. Whatever is left unfilled then carries into the next call, up to 11 times.
            </li>
            <li>
              <strong>Voided auctions:</strong> an auction is voided at the pin when it has no orders, when its price round is too old (over 25
              hours) or missing, or when its market has been halted. Every lock in it can be reclaimed at once.
            </li>
            <li>
              <strong>Abandoned auctions:</strong> if a pinned auction is not settled within an hour, anyone can abandon it, and every order owner
              reclaims their lock.
            </li>
            <li>
              <strong>Left-out orders:</strong> the settlement may leave out an order it cannot read. That order is not filled, and its owner reclaims
              the lock.
            </li>
          </ul>
        </Section>

        <Section id="rfq" title="RFQ blocks">
          <p>
            Two parties who have agreed a trade can cross it as a private block. One of them opens an RFQ block on the desk with a call time, and both
            place one order into it. After the call, an <code>rfq_cross</code> proof shows the two orders cross whole at the reference price (opposite
            sides, the same size, inside both limits), or both locks are refunded. The print shows the reference and the block size; it does not show who
            traded.
          </p>
          <p>
            Anyone can place an order into an open block. A stranger's order cannot take the trade: it only makes the cross fail, and both parties are
            refunded.
          </p>
        </Section>

        <Section id="v2" title="V2: private spot (live)">
          <p>
            V2 is a second shielded pool on Elysium, built next to V1 and live with <strong>very low caps</strong> while it is new: about $100 an
            order and $500 a call. Open it at <A href="/v2">useluminaries.com/v2</A>. V1 keeps running exactly as described on this page.
          </p>
          <ul>
            <li>
              <strong>Private sending.</strong> Transfers, withdrawals, orders and order reclaims are sent by Luminary's relayer, which pays the gas,
              so your wallet appears on chain only when you deposit. It is on by default; switch it off on your account to send from your wallet.
            </li>
            <li>
              <strong>Encrypted backup.</strong> Under backup on your account, download your notes and orders as one file sealed with
              ML-KEM-768 and a classical key to your own account keys: keep it anywhere. Open it with the same wallet on any device to see
              your balances, each note checked against the chain without Luminary&apos;s server.
            </li>
            <li>
              <strong>Payment requests.</strong> Under Share on your account, enter an amount (and a note if you like) to get a link and QR code
              that ask for it. Whoever opens it sees V2 with your address and the amount filled in, checks them and sends privately. The amount
              and note travel only in the link: nothing is stored, and nothing on chain shows the request.
            </li>
            <li>
              <strong>Hourly sealed calls.</strong> Each market (UBTC, UETH, USOL and WHYPE against USDC) has a call every full hour. Orders are
              sealed until the call; then every crossable order fills at one price within 5% of the Chainlink reference, proven on chain.
            </li>
            <li>
              <strong>Your keys, your device.</strong> One signature, the same message as V1, derives your private keys in the browser, so V1 and V2
              share one private identity. Every proof for a deposit, an order or a withdrawal is made on your device.
            </li>
            <li>
              <strong>Screened like V1.</strong> V2 has its own screening gate. Deposits are checked against the sanctions list within a minute or
              two, and orders and withdrawals prove their deposit is in the approved set.
            </li>
            <li>
              <strong>Bigger calls.</strong> Up to 192 orders a call, cleared in 64-order shards that settle together in one transaction.
            </li>
          </ul>
          <p>
            <strong>Using it.</strong> Connect a wallet on Elysium and unlock. Deposit USDC or a market's token. Once it is screened, choose a
            market, buy or sell, a quantity and a limit price, and place the sealed order before the call closes. A buy locks the most it can pay
            including the fee; a sell locks the tokens. At the call, fills and refunds return to you as private notes. A call needs at least two
            orders, or it closes empty and you reclaim your lock from your orders list. Withdraw to the wallet you unlocked with, or send privately
            to another shielded address.
          </p>
          <p>
            <strong>Who can see what.</strong> Before the call, a V2 order is sealed to the operator's key, which the team holds: like V1 today, the
            team could read orders before the call, and nobody else can. The chain shows only a commitment until the call; after it, the clearing
            price and volume are public, while who traded what stays private. An order and a withdrawal are sent from your own wallet, so that
            address is visible as the sender.
          </p>
          <p>
            <strong>Post-quantum sealing.</strong> Encrypted data stored on chain today could be decrypted by a future quantum computer
            ("harvest now, decrypt later"). V2 seals every order with hybrid encryption: an elliptic-curve exchange <em>and</em> ML-KEM-768,
            the NIST post-quantum standard (FIPS 203), so reading one needs both secrets. Each order also carries a fresh 256-bit key, and its fill
            and refund are sealed back to you with it (AES-256), and so is the change of your own transfers.
          </p>
          <p>
            <strong>Post-quantum addresses.</strong> Your V2 shielded address now carries a 32-byte fingerprint of your ML-KEM key, so a payment
            to it is sealed with both locks too. The key itself (1,184 bytes) would make an address about 1,700 characters long, so it is
            published to a public directory when you unlock, and a sender's app fetches it and checks it against the fingerprint: the directory
            can withhold a key (the payment then stops, nothing is sent) but never swap one, and a payment is never quietly sent with the
            elliptic-curve lock alone. Older, shorter addresses still work and are paid classically. Not post-quantum yet: the zero-knowledge
            proofs and wallet signatures, which still rest on elliptic curves.
          </p>
          <p>
            <strong>Who controls V2 today.</strong> Since 9 December 2026, as in V1, V2's pool, market registry, lane desk and screening gate
            are owned by <strong>a TimelockController with a 48-hour delay</strong>, and the same 2-of-3 Safe is its only proposer, canceller
            and executor. Every change to caps, fees, markets or the screening gate, and every new module (a registered module can move funds
            out of the pool), is public for 48 hours before it can run. The team key that owned them before is now only the guardian: it can
            pause new deposits and orders or halt a market at once, and only the timelock can resume them. V2 orders are sealed to one operator key held by the team
            (not V1's 2-of-3 committee): if that key leaked, orders waiting for a call could be read. The pool contract keeps a{" "}
            <code>ragequit</code> exit (a deposit back to the wallet that made it, needing nothing from the team, and no pause stops it): the V2
            page's Exit tab sends it from your own wallet. It is public: it shows which deposit the value came from.
          </p>
          <p>
            <strong>Also live in V2:</strong> private perps on HyperEVM, hedged on HyperCore, and the lane that moves margin there (see{" "}
            <a href="#perps">V2 private perps</a>). <strong>Not live yet:</strong> other leveraged products, Square notes and outcome markets.
            They are built and tested but stay off until their own mainnet checks pass. V2 is new: start small.
          </p>
          <table className="stats-table">
            <thead>
              <tr>
                <th>V2 contract (Elysium)</th>
                <th>Address</th>
                <th>Role</th>
                <th>Source</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ["PoolV2", V2.PoolV2, "custody of notes, sealed orders, hourly calls and settlement"],
                  ["MarketRegistry", V2.MarketRegistry, "the four spot markets, their feeds and caps"],
                  ["ScreeningGate (V2)", V2.ScreeningGate, "association roots for V2's approved deposits"],
                  ["TimelockController (V2 owner, 48 h)", V2.Timelock, "owns the pool, the registry, the lane desk and the gate; the Safe proposes"],
                ] as const
              ).map(([name, address, role]) => (
                <tr key={name}>
                  <td>{name}</td>
                  <td>
                    <A href={addressUrl(address)}>
                      <code>{address}</code>
                    </A>
                  </td>
                  <td>{role}</td>
                  <td>
                    <A href={sourcify(address)}>Sourcify</A>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>
            Every V2 contract, its proof verifiers and their libraries included, is verified on Sourcify as a bytecode match of the public
            source. Source, circuits and tests: <A href={`${REPO}/tree/main/contracts/src/v2`}>contracts/src/v2</A>,{" "}
            <A href={`${REPO}/tree/main/circuits_v2`}>circuits_v2</A>, <A href={`${REPO}/tree/main/src/shielded/v2`}>src/shielded/v2</A>.
          </p>
        </Section>

        <Section id="cards" title="V2 cards (live)">
          <p>
            Prepaid Visa and Mastercard cards, bought and topped up from your V2 shielded balance. Open them at{" "}
            <A href="/v2/cards">useluminaries.com/v2/cards</A>. Nothing on chain links a card to the wallet that funded the pool.
          </p>
          <ul>
            <li>
              <strong>Unlock.</strong> The same signature that opens V2. It derives a card key from your account's spending secret; every request
              to the card service is signed by it, so the service knows which cards are yours without learning your wallet.
            </li>
            <li>
              <strong>Buy a card.</strong> Pick an online Visa or Mastercard ($10) or a Mastercard for Apple Pay and Google Pay ($20). Your
              device proves a private payment of USDC from your shielded balance to the Luminary card account; our relayer sends it, so your
              wallet never appears and the payment carries no fee. Once it is mined the card is issued, usually within two minutes.
            </li>
            <li>
              <strong>Top up.</strong> From $5 at a time, up to $100 per card a day, paid the same way. The card issuer keeps 2.8% plus a network
              fee, which comes off the amount that lands on the card.
            </li>
            <li>
              <strong>Use it.</strong> Open a card and choose Show card details: your wallet signs again, then the number, expiry and CVV show on
              your screen for one minute. They are never stored or logged by Luminary. If a shop asks for a verification code, Check for a
              verification code shows it.
            </li>
            <li>
              <strong>Freeze or cash out.</strong> Freeze a card in one click if you lose track of it (its balance stays), and unfreeze it
              the same way. Cash out moves what is left on a card back to your shielded balance: the issuer returns it to the card account
              with no fee, then the card treasury pays it to you privately, usually within a few minutes.
            </li>
            <li>
              <strong>Gift a card by link.</strong> Turn a card into a link and send it to anyone: they open it, see the card and spend it, and
              are never told who sent it. Until it is opened you can take it back; once it is opened, Luminary no longer records who gave it.
              The link is the card, so send it privately.
            </li>
            <li>
              <strong>Post-quantum card details.</strong> When you show a card's number, expiry and CVV, or a verification code, they are
              sealed with ML-KEM-768 (and a classical key) to keys your browser makes for that one request, and opened only in that tab.
              Someone recording the traffic today could not read them even with a future quantum computer.
            </li>
            <li>
              <strong>Post-quantum signed requests.</strong> Every card action (issuing, topping up, showing details, freezing, gifting,
              cashing out) is signed by two keys from your wallet signature: the usual one and an ML-DSA-65 post-quantum key. Luminary checks
              both, and remembers your post-quantum key from your first request. The post-quantum key does not come from the usual one, so
              breaking that key with a future quantum computer is not enough to forge your card actions.
            </li>
            <li>
              <strong>Named cards.</strong> Give each card a private name, like Netflix or Amazon, to see which shop has which card and freeze
              only that one if it leaks. The name is encrypted in your browser before it is saved: Luminary stores it but cannot read it.
            </li>
            <li>
              <strong>Readable activity.</strong> Each card's activity shows amounts in the currency you paid in (HK$, CA$, €), the shop's
              name and country, and the $0 checks shops and phone wallets run on a card as "Card check", with declined payments greyed out.
            </li>
            <li>
              <strong>Burner cards.</strong> Turn on burner mode for a card and it freezes itself after its next purchase, within about a
              minute: good for a one-off shop or a free trial that would renew. A $0 card check does not count. Whatever is left on the
              card stays yours and can be cashed out.
            </li>
            <li>
              <strong>Spending caps.</strong> Give a card a monthly cap in dollars. Once this month&apos;s purchases reach it, the card
              freezes itself within about a minute, and it unfreezes on the 1st of the next month. Payments in other currencies count at
              the day&apos;s exchange rate. A card you froze yourself stays frozen.
            </li>
            <li>
              <strong>Low-balance alerts.</strong> Pick an amount for a card and the cards page warns you once its balance drops
              under it, so you can top up before a payment is declined. The amount stays in your browser: Luminary never sees it.
            </li>
            <li>
              <strong>Statements.</strong> Download any month of a card&apos;s activity as a spreadsheet (CSV): each payment with its
              shop, country, status and currency, money out and money in. The file is built in your browser; nothing new is stored.
            </li>
            <li>
              <strong>Never lost, never twice.</strong> Every card and top-up is recorded by its reference. One payment backs one card or top-up;
              if the issuer refuses after you paid, it is retried until it goes through, even if you close the page. If the card account is
              short, you are told before anything is paid.
            </li>
            <li>
              <strong>Limits.</strong> Up to three new cards a day per account, and up to $100 of top-ups per card a day. They limit adding money,
              not what a card can hold.
            </li>
          </ul>
          <p>
            <strong>What others can see.</strong> On chain: a payment into the pool sent by a relayer, nothing more. The card issuer (Izipay)
            sees your card's top-ups and purchases, and merchants see purchases, as with any card. Luminary, receiving each payment for the card
            account, can see which deposit it came from, as with any V2 note it receives. Cards are prepaid and held by the issuer: keep on them
            only what you plan to spend.
          </p>
        </Section>

        <Section id="perps" title="V2 private perps (live)">
          <p>
            BTC and ETH perpetuals on HyperEVM, open since 4 December 2026 at <A href="/v2/perps">useluminaries.com/v2/perps</A>. Orders are
            sealed and proven on your device and trade in a call every 15 minutes; Luminary hedges each call&apos;s net on HyperCore. The launch
            caps are deliberately small.
          </p>
          <ul>
            <li>
              <strong>Margin.</strong> Perps use USDC margin notes in the HyperEVM pool. On the perps page, Deposit puts USDC from your wallet into
              Elysium&apos;s V2 pool as margin (your wallet switches to Elysium), Move to perps sends it over the lane to HyperEVM, Move back
              returns it, and Withdraw sends Elysium margin to your wallet through the relayer. A move spends one note of exactly the amount (split
              off first), pays a fresh exit address of yours on the other side and takes about a minute: the lane is vouched for by one team key,
              which attests it there, and then the page completes it into a margin note. What arrives over the lane is capped at $10 a day on each
              side across all users; a move that waits (the day&apos;s cap reached, or the page closed) stays listed in that browser with Finish
              the move.
            </li>
            <li>
              <strong>Markets.</strong> BTC-PERP and ETH-PERP, up to 2x leverage, 1% maintenance margin. An order is at least 0.001 of the asset
              (the circuit&apos;s smallest) and at most 0.0012 BTC (about $55) or 0.02 ETH (about $29), with at least $5 of margin,
              and a call takes at most three times that per market. The desk hedges at most $75 across both markets, at 5x on its
              HyperCore margin; a call whose net it cannot hedge is abandoned and every order in it can be taken back.
            </li>
            <li>
              <strong>Tickets.</strong> The order form opens on Ticket: choose long or short and a stake of $10, $25 or $50, placed at
              the market&apos;s top leverage (2x) as a market order. The stake is the ticket&apos;s whole margin, so it is the most it can
              lose (a position&apos;s value never goes below zero). Before you place it the page shows that, the price at which it ends
              (its liquidation bucket&apos;s edge at today&apos;s mark: it can end up to one grid step early), and the fee: Luminary
              takes none, though funding applies hourly. A ticket is an ordinary sealed order and position, closed like any other.
              Stakes a market cannot take at the current price are greyed out, since each market&apos;s order range is small for now: a
              BTC ticket is $25 (its order range is 0.001 to 0.0012 BTC, about $47 to $56 of size) and an ETH ticket $10 (0.001 to 0.02
              ETH, up to about $29 of size).
              Custom order keeps the free size, leverage and limit below.
            </li>
            <li>
              <strong>Placing an order.</strong> Choose long or short, a size in USD and the leverage. The page proves the order on your device
              (<code>ticket_order</code>), seals it to the keeper&apos;s operator key and to you, and Luminary&apos;s relayer sends it, so your
              wallet does not appear. With no limit price it is a market order, its limit 0.5% through the mark; or type a limit
              price: a long fills only if the call&apos;s price is at or below it, a short at or above, and otherwise the margin comes
              back. The size is counted at the limit, and a short keeps 1% more margin so it can still fill a little above its limit.
              Under the form, the page shows the sizes the market takes at that limit (or at the mark), in red when yours is outside them.
            </li>
            <li>
              <strong>Until filled, stops and take-profits.</strong> These run in your browser, only while the perps page is open there.
              A limit order marked Until filled is placed again into each call until it fills: an unfilled one (or the part left after
              a partial fill) goes into the next call, and one whose call was voided is taken back first. Exits on a position set a stop
              and a take-profit: when HyperCore&apos;s mark reaches either, the page closes the whole position in the next call. That close
              fills at the call&apos;s price, which can be worse than the level, and nothing is placed while the page is closed. Each
              placement is an ordinary order (proven on your device, sent by the relayer); the levels themselves stay in your browser
              and are sent nowhere.
            </li>
            <li>
              <strong>The call.</strong> At the call time the call is pinned at HyperCore&apos;s oracle price, or voided if the mark disagrees
              with it by more than 1%. One order is enough: the desk is the other side of what does not cross, so a lone order fills
              against the hedge (its side and size are then the call&apos;s public net, never who placed it; HyperCore takes no hedge
              under $10, so a lone order below that comes back unfilled). A call with no order is voided. An order takes part if the reference meets its limit and
              its leverage and liquidation distance check out. Buys and sells cross inside the pool at the reference; the net goes to HyperCore as
              one immediate-or-cancel order within 0.3% of the oracle. Everyone in the call fills at one blended price: the reference for the
              crossed part, HyperCore&apos;s fill for the hedged part. The lighter side fills in full, the heavier side pro rata to what crossed
              plus what HyperCore filled, and unfilled margin comes back. The settlement is proven (<code>ticket_clear_v2</code>) before
              anything applies.
            </li>
            <li>
              <strong>Your positions.</strong> A fill becomes a private position note. The page shows each at HyperCore&apos;s mark with its
              profit or loss (funding counted, a loss never beyond the margin) and how far the mark is from liquidation, computed in your browser;
              a position within 5% of its liquidation level is flagged at the top of your account, with Add margin and Close. History lists
              each position closed (in which call, at what price) or liquidated and claimed, with what came back and the result, rebuilt
              in your browser from your own sealed results. Details on a position shows the call it opened in and when, its fill
              price and size, its margin and leverage at entry, and its liquidation bucket with the price at which the whole bucket is
              liquidated, read from your own sealed order and its result.
              Close joins the next call as a close order; the payout comes back as margin at that call&apos;s price. Margin adds margin
              to a position from one margin note of the same deposit, moving its liquidation level away, or takes some out as a margin
              note, as long as what stays is within 2x at the reference price and its liquidation level two grid steps from it. Both are
              proven on your device (<code>ticket_margin</code>) and sent by the relayer, outside the calls; amounts are in whole cents.
            </li>
            <li>
              <strong>Funding.</strong> HyperCore&apos;s hourly rate, accrued at most once an hour and capped at 4%, priced at the reference.
              What longs and shorts have paid is tracked per market and counted in a position&apos;s value when it closes. Funding on a
              position lists each hour since it opened: the rate, the price it was counted at and what it paid or received at its size
              now, with the total. The hourly accruals are public; what they meant for your position is worked out in your browser.
            </li>
            <li>
              <strong>Liquidation.</strong> Each position sits in a bucket on a fixed price grid ($244 for BTC, $8 for ETH) at its 1%
              maintenance level, at most one step early. Anyone can liquidate a bucket once the reference reaches its edge (with the mark
              agreeing). What is left of a liquidated position can be claimed at the price and funding recorded then: the page marks it as
              liquidated, shows what is left, and Claim proves it on your device (<code>ticket_claim</code>) and brings it back as margin.
            </li>
            <li>
              <strong>Taking an order back.</strong> Cancel it until two minutes before its call, or take it back once the call is voided; a call
              pinned but not settled within two hours can be abandoned by anyone, and its orders taken back. An open order&apos;s margin comes back
              as a margin note, a close order&apos;s position unchanged.
            </li>
          </ul>
          <p>
            <strong>What is public.</strong> Each call&apos;s number of orders, its net (buys minus sells), the hedge on HyperCore and the
            price everyone filled at. At settlement, each new position&apos;s side and liquidation bucket, so liquidations can be enforced; a
            close order shows its position&apos;s side and bucket when placed, and a margin change its side, old and new bucket and
            whether margin went in or out (not the amount, though the bucket change narrows it). With the call&apos;s price, a bucket also tells roughly how
            leveraged that position is (to within one grid step). Never an order&apos;s owner, and never its margin in dollars. Sizes are
            hidden inside a call&apos;s net, which needs other orders to hide in: an order alone in its call is the whole net, so its side
            and size are public (not who placed it), and with few orders the net and the sides narrow down what each was. The more
            orders, the less they say.
          </p>
          <p>
            <strong>Who sees more.</strong> The perps keeper, run by the team, opens every sealed order with the operator key to clear the call,
            so it sees each order&apos;s size, side, limit and margin and the position it becomes. Anyone holding that key could read orders
            waiting in a call. The keeper also schedules calls, hedges, settles, accrues funding and liquidates; if it stops, calls are not
            settled, and their orders can be taken back after the two-hour deadline. The page shows this from public events alone: a
            market is marked paused when no call is scheduled ahead and its last call is more than one slot (plus five minutes) in
            the past, so nothing can be placed until the keeper resumes, and running late when one of its past calls is still
            settling twenty minutes after its time.
          </p>
          <p>
            <strong>Who controls it.</strong> As with V2 spot, the HyperEVM pool, the perps contracts, the hedging desk and the lane are owned by
            a 48-hour timelock that only the 2-of-3 Safe can use (since 9 December 2026); a team key can still halt a market at once. The market
            registry and the outcome desk are owned by OutcomeAdmin (<code>0xaCDE57Af3198F378cf95842a7572E9BB613789C0</code>), which that
            timelock runs: through it, one team key (the daily outcome lister) can list one new outcome market a day without the delay, always
            with the same fixed settings, and cannot change a market once it is listed. Winners are paid from the pool&apos;s settlement buffer, which the hedging desk refills from the
            hedge&apos;s gains; a settlement waits until the buffer holds what it pays. A net smaller than one HyperCore lot is not hedged and
            stays with the pool.
          </p>
          <table className="stats-table">
            <thead>
              <tr>
                <th>Perps contract (HyperEVM)</th>
                <th>Address</th>
                <th>Role</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ["PoolV2 (HyperEVM)", HYPEREVM.PoolV2H, "custody of margin and position notes"],
                  ["TicketDesk", HYPEREVM.TicketDesk, "calls: sealed orders, pinning, hedging, proven settlement, take-back"],
                  ["TicketBook", HYPEREVM.TicketBook, "liquidation buckets and their price grid"],
                  ["PositionDesk", HYPEREVM.PositionDesk, "claims of liquidated positions, margin changes"],
                  ["CoreDesk", HYPEREVM.CoreDesk, "the HyperCore account that hedges each call's net"],
                  ["RefReader", HYPEREVM.RefReader, "HyperCore's oracle price, checked against the mark"],
                  ["MarketRegistry (HyperEVM)", HYPEREVM.MarketRegistry, "the perps markets and their caps"],
                  ["LaneDesk (HyperEVM)", HYPEREVM.LaneDeskH, "margin to and from Elysium"],
                  ...(HYPEREVM.StockTicketDesk
                    ? ([
                        ["Stock TicketDesk", HYPEREVM.StockTicketDesk, "calls on stock perps (HyperCore's xyz dex)"],
                        ["Stock TicketBook", HYPEREVM.StockTicketBook, "the stock desk's liquidation buckets"],
                        ["Stock PositionDesk", HYPEREVM.StockPositionDesk, "the stock desk's claims and margin changes"],
                        ["Stock CoreDesk", HYPEREVM.StockCoreDesk, "the HyperCore account that hedges stock calls on xyz"],
                      ] as const)
                    : []),
                ] as const
              ).map(([name, address, role]) => (
                <tr key={name}>
                  <td>{name}</td>
                  <td>
                    <A href={`https://hyperevmscan.io/address/${address}`}>
                      <code>{address}</code>
                    </A>
                  </td>
                  <td>{role}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>

        <Section id="funds" title="Your funds">
          <ul>
            <li>
              <strong>Notes.</strong> Your balance in the pool is a set of private notes, each a commitment only your keys can open. Your keys are
              derived from a signature by your wallet in the browser and are never sent to a server.
            </li>
            <li>
              <strong>Withdraw</strong> to any address. A withdrawal can be relayed, so your wallet does not send it, with a relayer fee paid in HYPE
              from your notes; or you can submit it from your own wallet.
            </li>
            <li>
              <strong>Send privately</strong> to another account's shielded address (lm…, from its Treasury): the amount and both parties stay
              hidden in the pool. The address carries a checksum, so a typo is refused. Received value keeps the label of the deposit it came
              from: the recipient can withdraw it once screening has approved that deposit; until then it can only go back to the sender's
              deposit address.
            </li>
            <li>
              <strong>Ragequit.</strong> Every deposit can always go back to the address that made it, with no screening, no operator, no owner and
              no pause able to stop it. In the app it is Treasury's Emergency exit; it is also a public function on the AuctionPool
              contract. It reveals which deposit the value came from, and your wallet pays the gas.
            </li>
            <li>
              <strong>Nobody can move your notes.</strong> No role can spend a user's notes or create notes. Every movement needs a proof from the
              note's owner.
            </li>
          </ul>
        </Section>

        <Section id="privacy" title="What is private, what is public">
          <table className="stats-table">
            <thead>
              <tr>
                <th>Public on chain</th>
                <th>Private</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Deposits: wallet, token and amount</td>
                <td>Which notes you hold after depositing, and their amounts</td>
              </tr>
              <tr>
                <td>Withdrawals: recipient, token and amount</td>
                <td>Which deposit a withdrawal comes from</td>
              </tr>
              <tr>
                <td>Each auction's clearing price and volume</td>
                <td>Individual orders, to other traders and the public</td>
              </tr>
              <tr>
                <td>That an order was placed into an auction</td>
                <td>Who placed it, when the order is relayed</td>
              </tr>
            </tbody>
          </table>
          <p className="docs-note">
            Orders are sealed to a 2-of-3 threshold committee: at settlement, two members' partial decryptions open them. Today{" "}
            <strong>all three member shares are held by the team</strong>, so the team can still read orders before the call. Once independent
            members hold the shares (after a fresh key ceremony), no single party can open an order before its auction is pinned.
          </p>
          <p>
            You can show your own history to an auditor without giving up control. The DisclosureRegistry publishes your viewing material sealed to
            the auditor's key: they can rebuild your notes, orders and results from public data, but cannot spend. A grant cannot be taken back once
            read. In the app, the Disclosure page shares access, downloads your statement, and lets an auditor open what was shared with them.
          </p>
        </Section>

        <Section id="proofs" title="Zero-knowledge proofs">
          <p>
            Every state change in the pool is backed by a proof written in Noir and proven with UltraHonk (Barretenberg). Proofs you need are generated
            in your browser; the contracts check each one against an on-chain verifier.
          </p>
          <table className="stats-table">
            <thead>
              <tr>
                <th>Circuit</th>
                <th>Proves</th>
              </tr>
            </thead>
            <tbody>
              <tr><td><code>deposit</code></td><td>the new note holds exactly the asset and amount the pool received</td></tr>
              <tr><td><code>tree_update</code></td><td>a batch of notes was appended to the pool's Merkle tree</td></tr>
              <tr><td><code>transact</code></td><td>up to two notes become two notes, releasing an amount and a relayer fee (withdrawals, transfers, merges)</td></tr>
              <tr><td><code>order_validity</code></td><td>an order locks part of a note you own, above the market minimum, with valid terms</td></tr>
              <tr><td><code>auction_clear</code></td><td>up to 64 orders cleared at one p* inside the band, volume maximized, every output correct</td></tr>
              <tr><td><code>reclaim</code></td><td>an order's owner takes the lock back (cancel, voided or abandoned auction, left-out order)</td></tr>
              <tr><td><code>rfq_cross</code></td><td>a two-party block crossed whole at the reference, or both sides refunded</td></tr>
            </tbody>
          </table>
        </Section>

        <Section id="prices" title="Prices">
          <p>
            Elysium has no price oracle of its own. Chainlink's feeds on HyperEVM are carried to Elysium by a permissionless relay: anyone can call it,
            and the mirror on Elysium accepts only the relay's bridge messages and never rolls a price back. The operator relays before each call, but
            cannot set a price.
          </p>
          <p>
            The pool voids an auction whose price round is more than 25 hours old. A price can still lag within that window, for example when the feed
            has not been relayed recently. <strong>Set a limit price</strong> on your orders; RFQ orders in particular cross at the reference.
          </p>
        </Section>

        <Section id="screening" title="Screening">
          <p>
            Orders and withdrawals prove that their deposit is in an approved set (the association set) without saying which deposit it is. A deposit
            is approved when its depositor passes Chainalysis's sanctions oracle, read on Ethereum, and is not on the owner's blocklist. Screening fails
            closed: while the check cannot run, a new deposit waits. A deposit that is not approved can always ragequit back to its depositor.
          </p>
        </Section>

        <Section id="governance" title="Governance and roles">
          <ul>
            <li>
              <strong>Owner:</strong> a TimelockController with a 48-hour delay owns the pool and the gate. Every owner action is public 48 hours
              before it can run. The deployer holds no role.
            </li>
            <li>
              <strong>Safe (2-of-3):</strong> the only proposer of the timelock. As guardian it can pause deposits or halt a market at once; only the
              timelock can resume either. Exits stay open throughout.
            </li>
            <li>
              <strong>Operator:</strong> schedules calendar auctions, relays prices, pins, clears and settles, appends deposits to the tree, relays
              users' transactions and posts the approved set. It cannot move user funds, set prices or change any setting.
            </li>
            <li>
              <strong>The contracts are not upgradeable:</strong> no proxies and no <code>delegatecall</code>.
            </li>
            <li>
              <strong>Advisory votes:</strong> LUMI holders vote on <a href="/vote">/vote</a> about what the team builds and changes next. Votes are
              signed in the wallet, weighed by LUMI at a snapshot block and public; they advise the team, and the Safe and the timelock still make every
              change.
            </li>
          </ul>
        </Section>

        <Section id="lumi" title="LUMI">
          <p>
            LUMI ("Luminaries") is Luminary's token on Elysium, at{" "}
            <A href={addressUrl(LUMI.address)}>
              <code>{LUMI.address}</code>
            </A>
            . It launched on the Montra launchpad with 1,000,000,000 minted once; 50,467,450 have since been burned to the dead address. The token is a
            minimal proxy that cannot be upgraded, with no mint, owner, pause or blacklist function. The launch, the contract and every burn are listed
            with their transactions in <A href={`${REPO}/blob/main/TOKEN.md`}>TOKEN.md</A>. Montra pays the team a creator fee in HYPE on LUMI
            trades: 278.63 HYPE in 51 claims up to 10 Dec 2026, which were team income (about 242 swapped to USDC and moved off Elysium, about 22
            spent buying LUMI). None of it came from user funds. From now on these fees go to a contract with no owner that sends 70% to operations
            and 30% to the Safe, with every fee and split public on chain, at{" "}
            <A href={addressUrl("0x9f37FD569ef72AA136fE8d8E4d574AC9f0A10DEf")}>
              <code>0x9f37…0DEf</code>
            </A>
            ; TOKEN.md has the details.
          </p>
          <ul>
            <li>
              <strong>What it does today:</strong> <a href="/vote">advisory votes</a> weighed by LUMI at a snapshot block, and settlement alerts
              offered to wallets holding LUMI (checked in the browser, so a convenience, not a protocol feature).
            </li>
            <li>
              <strong>What it does not do:</strong> it has no role in the protocol's contracts yet. No fees are paid in it or shared with holders,
              holding it earns nothing, and orders and exits are the same for everyone.
            </li>
            <li>
              <strong>Planned, not live:</strong> a LUMI bond for members of the threshold committee, once independent members join it.
            </li>
          </ul>
        </Section>

        <Section id="risks" title="Known risks">
          <p>
            The full list, with what bounds each risk, is in the public repository's{" "}
            <A href={`${REPO}/blob/main/SECURITY.md`}>SECURITY.md</A>. The main ones:
          </p>
          <ul>
            <li>The team holds all three committee shares, so it can read sealed orders before the call, until independent members hold them.</li>
            <li>V2 (live, very low caps) is owned by a 48-hour timelock run by the same Safe as V1; one team key can still pause it or halt a market at once, but not move funds. Its orders are sealed to one team-held operator key.</li>
            <li>The Safe's three signer keys are kept on one computer, so one compromise of it gives a quorum. The 48-hour timelock bounds what a compromise could do, and exits stay open.</li>
            <li>The tokens are only as good as the bridges and issuers behind them. WHYPE crosses through its own bridge gateway, and its token contract is upgradeable.</li>
            <li>Prices cross a bridge and can lag within the 25-hour limit. Use limit prices.</li>
            <li>Deposits and withdrawals are linked to the wallets that make them.</li>
          </ul>
        </Section>

        <Section id="contracts" title="Contracts">
          <p>
            Elysium mainnet, chain ID {CHAIN_ID}. Every contract below is verified on Sourcify as an exact match of the source at tag{" "}
            <code>elysium-v1</code>, as are the seven proof verifiers, their libraries and the mirrored price feeds.
          </p>
          <table className="stats-table">
            <thead>
              <tr>
                <th>Contract</th>
                <th>Address</th>
                <th>Role</th>
                <th>Source</th>
              </tr>
            </thead>
            <tbody>
              {contracts.map(([name, address, role]) => (
                <tr key={name}>
                  <td>{name}</td>
                  <td>
                    <A href={addressUrl(address!)}>
                      <code>{address}</code>
                    </A>
                  </td>
                  <td>{role}</td>
                  <td>
                    <A href={sourcify(address!)}>Sourcify</A>
                  </td>
                </tr>
              ))}
              {d && (
                <tr>
                  <td>PriceRelay (HyperEVM, chain 999)</td>
                  <td>
                    <code>{d.PriceRelay}</code>
                  </td>
                  <td>carries Chainlink rounds to Elysium</td>
                  <td>
                    <A href={sourcify(d.PriceRelay, 999)}>Sourcify</A>
                  </td>
                </tr>
              )}
              {d && (
                <tr>
                  <td>Safe (2-of-3)</td>
                  <td>
                    <A href={addressUrl(d.safe)}>
                      <code>{d.safe}</code>
                    </A>
                  </td>
                  <td>proposer and guardian</td>
                  <td>Safe's own contract</td>
                </tr>
              )}
            </tbody>
          </table>
          <table className="stats-table">
            <thead>
              <tr>
                <th>Token</th>
                <th>Address on Elysium</th>
                <th>Smallest order</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(d?.tokens ?? {}).map(([symbol, address]) => (
                <tr key={symbol}>
                  <td>{symbol}</td>
                  <td>
                    <A href={addressUrl(address)}>
                      <code>{address}</code>
                    </A>
                  </td>
                  <td>{{ USDC: "25", UBTC: "0.001", UETH: "0.02", USOL: "0.5", WHYPE: "0.5" }[symbol] ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>

        <Section id="verify" title="Verify it yourself">
          <ul>
            <li>
              <strong>Source:</strong> the code for the contracts, circuits, app and operator is public at <A href={REPO}>{REPO.replace("https://", "")}</A>,
              with build and test instructions.
            </li>
            <li>
              <strong>Deployed code:</strong> each contract's Sourcify page shows the exact source it runs.
            </li>
            <li>
              <strong>Live build:</strong> <A href="/api/status">/api/status</A> shows the commit this site was built from and the matching public
              commit.
            </li>
            <li>
              <strong>Activity:</strong> <a href="/stats">/stats</a> counts deposits, orders, auctions, prints, RFQ blocks and withdrawals in your
              browser, straight from the chain, and shows the query it uses.
            </li>
            <li>
              <strong>Prints:</strong> every clearing price and volume is in the PrintRegistry's events and on the app's public prints view.
            </li>
          </ul>
        </Section>
      </div>
      <SiteFooter />
    </main>
  );
}

export const Route = createFileRoute("/docs")({
  head: () => ({
    meta: [
      { title: "Documentation — Luminary" },
      { name: "description", content: "How Luminary's sealed call auctions on Elysium work: orders, clearing, proofs, prices, screening, governance, risks and contracts." },
      { property: "og:title", content: "Documentation — Luminary" },
      { property: "og:description", content: "How Luminary's sealed call auctions on Elysium work." },
    ],
  }),
  component: Docs,
});

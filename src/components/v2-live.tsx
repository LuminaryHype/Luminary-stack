// Luminary V2 on Elysium: private spot with sealed calls, for anyone with a wallet. The account and every proof live in
// the browser (v2-app.tsx); the server only indexes the pool's public logs and screens deposits as V1 does.
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { LiveAccount } from "@/components/v2-app";
import { CallBoard } from "@/components/v2-board";
import { HedgeDesk } from "@/components/v2-hedge";

export default function V2Live() {
  return (
    <main className="landing editorial-page">
      <SiteHeader active="v2" />
      <section className="section-wrap stats-page">
        <p className="eyebrow orange">LUMINARY V2 · PRIVATE SPOT ON ELYSIUM</p>
        <h1>Sealed orders. One clearing price.</h1>
        <p className="muted">
          Deposit into V2's shielded pool, then place sealed buy and sell orders for UBTC, UETH, USOL and WHYPE in hourly calls. Nobody sees your
          order before the call; every order in it clears at one price, proven on chain. Every proof is made on your device. Very low caps while V2 is
          new: about $100 an order.
        </p>
        {import.meta.env.VITE_CARDS_LIVE === "true" && (
          <p className="muted" style={{ marginTop: 10 }}>
            New: <a href="/v2/cards">prepaid cards</a>, paid and topped up privately from your V2 shielded balance.
          </p>
        )}
        <CallBoard />
        <LiveAccount net="elysium" />
        <p className="muted" style={{ marginTop: 18 }}>
          Deposits are screened as in V1: a deposit from a sanctioned address never joins the approved set, and withdrawals and orders prove their
          deposit is in it. Screening runs every minute, so a new deposit can be withdrawn or traded a minute or two after it lands.
        </p>
        <HedgeDesk />
      </section>
      <SiteFooter />
    </main>
  );
}

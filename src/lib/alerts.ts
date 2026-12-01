// Settlement alerts (a LUMI holder perk): the notification text for an order that just left "open" or "pinned".
export interface AlertOrder {
  status: string;
  side: string;
  symbol: string;
  filled: string;
  pStar: string | null;
  rolled: boolean;
}

/** The alert body for `o`, whose status was `was` at the last refresh, or null when nothing worth an alert happened. */
export function settlementAlert(was: string | undefined, o: AlertOrder): string | null {
  if (!was || was === o.status || (was !== "open" && was !== "pinned")) return null;
  if (o.status === "settled") {
    if (Number(o.filled) > 0) return `${o.side === "BUY" ? "Bought" : "Sold"} ${o.filled} ${o.symbol} at ${o.pStar ?? "the clearing price"} USD${o.rolled ? "; the rest rolls to the next call" : ""}.`;
    return `Not filled${o.rolled ? "; it rolls to the next call" : "; your lock comes back as a note"}.`;
  }
  if (o.status === "void") return "The auction was voided. Reclaim your lock in My orders.";
  if (o.status === "cancelled" || o.status === "reclaimed") return "Your lock is back in your treasury.";
  return null;
}

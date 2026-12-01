// Settlement alerts (a LUMI holder perk): the notification text for an order that just left "open" or "pinned".
// Notifications are shown and kept by the operating system (lock screen, notification history, synced devices), so the
// text never carries a side, size, price or market: it only says that something happened, and the details stay in the app.
export interface AlertOrder {
  status: string;
}

export const ALERT_TITLE = "Luminary";

/** The alert body for `o`, whose status was `was` at the last refresh, or null when nothing worth an alert happened. */
export function settlementAlert(was: string | undefined, o: AlertOrder): string | null {
  if (!was || was === o.status || (was !== "open" && was !== "pinned")) return null;
  if (o.status === "settled") return "One of your orders settled. Open Luminary to see the result.";
  if (o.status === "void") return "One of your auctions was voided. Open Luminary to reclaim your lock.";
  if (o.status === "cancelled" || o.status === "reclaimed") return "A lock is back in your treasury.";
  return null;
}

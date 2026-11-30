// AuctionCalendar: which auctions run when. Pure; the scheduler plans the result into lum_auctions. Crypto trades every
// day, so every market has three calls a day, weekends included:
//   MIDNIGHT  00:00 UTC
//   OPEN      08:00 UTC
//   CLOSE     16:00 UTC

export type CalendarKind = "OPEN" | "CLOSE" | "MIDNIGHT";

export interface PlannedAuction {
  key: string;
  symbol: string;
  kind: CalendarKind;
  callTime: Date;
  tradingDay: string;
}

/** Each daily call: its kind and UTC hour. */
export const CALLS: readonly [CalendarKind, number][] = [
  ["MIDNIGHT", 0],
  ["OPEN", 8],
  ["CLOSE", 16],
];

/** The lum_auctions key of a planned auction: '<SYMBOL>:<KIND>:<call time ISO>'. */
export const auctionKey = (symbol: string, kind: string, callTime: Date) => `${symbol}:${kind}:${callTime.toISOString()}`;

/** Auctions with a call after `from`, for UTC days from `from`'s date through `days` days later. */
export function planAuctions(symbols: readonly string[], from: Date, days: number): PlannedAuction[] {
  const start = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const out: PlannedAuction[] = [];
  for (let i = 0; i <= days; i++) {
    const day = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
    for (const symbol of symbols) {
      for (const [kind, hour] of CALLS) {
        const callTime = new Date(start + i * 86_400_000 + hour * 3_600_000);
        if (callTime > from) out.push({ key: auctionKey(symbol, kind, callTime), symbol, kind, callTime, tradingDay: day });
      }
    }
  }
  return out.sort((a, b) => a.callTime.getTime() - b.callTime.getTime() || a.symbol.localeCompare(b.symbol));
}

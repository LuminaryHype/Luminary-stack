// V2 payment links and requests: /v2#send=<shielded address>, and for a request &amount=<USDC>&memo=<note>. The
// amount and note live only in the link (never on chain, never sent to Luminary): they prefill the sender's private
// transfer, which the sender checks before anything is sent.
import { parseAnyAddress } from "./pq";

export interface PayLink {
  to: string;
  amount: string; // decimal USDC, "" when the link asks for none
  memo: string;
}

export const MEMO_MAX = 80;

/** A payment link's address, amount and note from a URL hash; null unless the address is a valid shielded one. An
 * amount that is not a plain positive decimal (up to 6 places, under 10 million) is dropped, not guessed. */
export function parsePayLink(hash: string): PayLink | null {
  const q = new URLSearchParams(hash.replace(/^#/, ""));
  const to = (q.get("send") ?? "").trim();
  if (!/^lm[1-9A-HJ-NP-Za-km-z]+$/.test(to) || !parseAnyAddress(to)) return null;
  const a = q.get("amount") ?? "";
  const amount = /^\d{1,7}(\.\d{1,6})?$/.test(a) && Number(a) > 0 ? a : "";
  const memo = (q.get("memo") ?? "").replace(/\s+/g, " ").trim().slice(0, MEMO_MAX);
  return { to, amount, memo };
}

/** The link for `to`, with an amount and note when given (the same rules as parsePayLink). */
export function payLink(origin: string, to: string, amount = "", memo = ""): string {
  const q = new URLSearchParams({ send: to });
  if (/^\d{1,7}(\.\d{1,6})?$/.test(amount) && Number(amount) > 0) q.set("amount", amount);
  const m = memo.replace(/\s+/g, " ").trim().slice(0, MEMO_MAX);
  if (m) q.set("memo", m);
  return `${origin}/v2#${q.toString()}`;
}

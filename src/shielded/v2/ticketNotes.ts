// Perps order and position commitments, browser-safe (no clearing engine): exactly ticketClear.ts's commitTicketOrder,
// closeOrder and ticketNote, which ticketNotes.check.ts compares against it.
import { H } from "../protocol";
import { NOTE_KIND, noteV2, orderV2 } from "./notes";
import { ticketAux } from "./tickets";

const TAG_CLOSE = 14n;

export interface TicketOrder {
  owner: bigint;
  salt: bigint;
  label: bigint;
  close: boolean;
  long: boolean;
  qty: bigint;
  limitUsd: bigint; // open
  margin: bigint; // quote micro-units
  entryPx: bigint; // close
  paid0: [bigint, bigint]; // close
  bucket: bigint; // close
  gen: bigint; // close
}

export const ticketNote = (
  market: bigint,
  long: boolean,
  qty: bigint,
  entryPx: bigint,
  margin: bigint,
  paid0: [bigint, bigint],
  bucket: bigint,
  gen: bigint,
  owner: bigint,
  blinding: bigint,
  label: bigint,
) =>
  noteV2(
    NOTE_KIND.Ticket,
    market,
    margin,
    ticketAux(long, qty, entryPx, paid0, bucket, gen),
    owner,
    blinding,
    label,
  );

export const closeOrder = (o: TicketOrder, market: bigint) =>
  H(
    TAG_CLOSE,
    o.owner,
    market,
    BigInt(o.long),
    o.qty,
    o.entryPx,
    o.margin,
    o.paid0[0],
    o.paid0[1],
    o.bucket,
    o.gen,
    o.salt,
    o.label,
  );

export const commitTicketOrder = (o: TicketOrder, market: bigint) =>
  o.close
    ? closeOrder(o, market)
    : orderV2(
        NOTE_KIND.Ticket,
        o.owner,
        market,
        o.long,
        o.qty,
        true,
        o.limitUsd,
        false,
        0n,
        o.margin,
        o.salt,
        o.label,
      );

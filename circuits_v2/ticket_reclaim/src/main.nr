// TicketReclaimProof: an order's owner takes it back from a Capped Ticket call (a cancel while collecting, or a reclaim
// once the call was voided or abandoned). An open order returns its margin as a margin note; a close order returns the
// ticket it carried, unchanged, as a new Ticket note. Only the owner (owner key), only once (order nullifier), under
// the order's label.
use luminary::{blind, order_nullifier, owner_pub};
use luminary_v2::{KIND_MARGIN, KIND_TICKET, note2, order2};
use luminary_v2::tickets::{close_order, ticket_note};

fn main(
    secret: Field,
    label: Field,
    long: bool,
    qty: u128,
    limit_usd: u128,
    margin: u128,
    entry_px: u128,
    paid0: [u128; 2],
    bucket: u128,
    gen: u32,
    salt: Field,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    commitment: pub Field,
    spent: pub Field,
    refund: pub Field,
    close: pub bool,
) {
    let owner = owner_pub(secret);
    let back = if close {
        assert(commitment == close_order(owner, market, long, qty, entry_px, margin, paid0, bucket, gen, salt, label));
        ticket_note(market, long, qty, entry_px, margin, paid0, bucket, gen, owner, blind(salt, 3), label)
    } else {
        assert(commitment == order2(KIND_TICKET, owner, market, long, qty, true, limit_usd, false, 0, margin, salt, label));
        note2(KIND_MARGIN, quote_token, margin * quote_unit, 0, owner, blind(salt, 3), label)
    };
    assert(spent == order_nullifier(secret, commitment));
    assert(refund == back);
}

global USDC: Field = 0x7e8;
global MKT: Field = 3;

#[test]
fn an_open_order_returns_its_margin() {
    let owner = owner_pub(42);
    let c = order2(KIND_TICKET, owner, MKT, true, 500000, true, 61000000000, false, 0, 3000000000, 99, 7);
    let refund = note2(KIND_MARGIN, USDC, 3000000000, 0, owner, blind(99, 3), 7);
    main(42, 7, true, 500000, 61000000000, 3000000000, 0, [0, 0], 0, 0, 99, MKT, USDC, 1, c, order_nullifier(42, c), refund, false);
}

#[test]
fn a_close_order_returns_its_ticket() {
    let owner = owner_pub(42);
    let c = close_order(owner, MKT, false, 500000, 60000000000, 3000000000, [7, 9], 220, 1, 99, 7);
    let refund = ticket_note(MKT, false, 500000, 60000000000, 3000000000, [7, 9], 220, 1, owner, blind(99, 3), 7);
    main(42, 7, false, 500000, 0, 3000000000, 60000000000, [7, 9], 220, 1, 99, MKT, USDC, 1, c, order_nullifier(42, c), refund, true);
}

#[test(should_fail)]
fn another_key_cannot_reclaim() {
    let c = order2(KIND_TICKET, owner_pub(42), MKT, true, 500000, true, 61000000000, false, 0, 3000000000, 99, 7);
    let refund = note2(KIND_MARGIN, USDC, 3000000000, 0, owner_pub(43), blind(99, 3), 7);
    main(43, 7, true, 500000, 61000000000, 3000000000, 0, [0, 0], 0, 0, 99, MKT, USDC, 1, c, order_nullifier(43, c), refund, false);
}

#[test(should_fail)]
fn a_close_cannot_come_back_as_margin() {
    let owner = owner_pub(42);
    let c = close_order(owner, MKT, false, 500000, 60000000000, 3000000000, [7, 9], 220, 1, 99, 7);
    let refund = note2(KIND_MARGIN, USDC, 3000000000, 0, owner, blind(99, 3), 7);
    main(42, 7, false, 500000, 0, 3000000000, 60000000000, [7, 9], 220, 1, 99, MKT, USDC, 1, c, order_nullifier(42, c), refund, true);
}

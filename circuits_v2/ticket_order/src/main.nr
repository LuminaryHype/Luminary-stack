// TicketOrderProof: a sealed order in a Capped Ticket call.
//   open  (close = false) — spends a margin note of the quote token, locks `margin` of it into an open order (long or
//                           short `qty` at no worse than `limit_usd`), returns the rest as change. The side stays private.
//   close (close = true)  — spends a Ticket note into a close order carrying the whole ticket. Its side, bucket and
//                           generation are public, so the pool can refuse a ticket whose bucket was liquidated.
// Labels carry over (order, change and, later, every output keep the spent note's label); with `asp_root` != 0 the label
// is proven in the association set. Leverage and the liquidation distance are checked at clearing, against the pinned
// reference (ticket_clear_v2). Bounds keep every product in ticket_clear_v2 inside u128. `context` binds the placement
// (TicketDesk.placementContext: chain, desk, call and the hash of the sealed copies), so a proof seen in the mempool
// cannot be replayed with other sealed bytes, which would leave the operator an order it cannot open.
use luminary::{DEPTH, asp_leaf, nullifier, owner_pub, root_from_path};
use luminary_v2::{KIND_MARGIN, KIND_TICKET, note2, order2};
use luminary_v2::tickets::{close_order, ticket_note};

global MIN_QTY: u128 = 1000;
global MAX_QTY: u128 = 0x100000000000000; // 2^56 micro-units
global MAX_PRICE: u128 = 0x1000000000000; // 2^48 micro-USD
global MAX_MARGIN: u128 = 0x10000000000000000; // 2^64 quote micro-units
global MAX_PAID: u128 = 0x10000000000000000; // 2^64: funding indexes

fn main(
    secret: Field,
    label: Field,
    blinding: Field,
    leaf_index: u32,
    path: [Field; DEPTH],
    note_amount: u128, // open: the margin note's amount (quote base units)
    change_blinding: Field,
    long: bool,
    qty: u128,
    limit_usd: u128, // open only
    margin: u128, // quote micro-units: the lock (open) or the ticket's margin (close)
    entry_px: u128, // close only
    paid0: [u128; 2], // close only
    salt: Field,
    asp_index: u32,
    asp_path: [Field; DEPTH],
    root: pub Field,
    spent: pub Field,
    change: pub Field, // 0 for a close
    commitment: pub Field,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    close: pub bool,
    side: pub bool, // close: the ticket's side; open: false
    bucket: pub u128, // close: the ticket's bucket; open: 0
    gen: pub u32, // close: the ticket's generation; open: 0
    asp_root: pub Field,
    min_margin: pub u128,
    context: pub Field,
) {
    let _ = context;
    let owner = owner_pub(secret);
    assert((qty >= MIN_QTY) & (qty < MAX_QTY));
    assert((margin >= min_margin) & (margin > 0) & (margin < MAX_MARGIN));
    let input = if close {
        assert((entry_px > 0) & (entry_px < MAX_PRICE) & (paid0[0] < MAX_PAID) & (paid0[1] < MAX_PAID));
        assert(side == long);
        assert(change == 0);
        assert(commitment == close_order(owner, market, long, qty, entry_px, margin, paid0, bucket, gen, salt, label));
        ticket_note(market, long, qty, entry_px, margin, paid0, bucket, gen, owner, blinding, label)
    } else {
        assert((!side) & (bucket == 0) & (gen == 0));
        assert((limit_usd > 0) & (limit_usd < MAX_PRICE));
        let locked = margin * quote_unit;
        assert(locked <= note_amount);
        assert(change == note2(KIND_MARGIN, quote_token, note_amount - locked, 0, owner, change_blinding, label));
        assert(commitment == order2(KIND_TICKET, owner, market, long, qty, true, limit_usd, false, 0, margin, salt, label));
        note2(KIND_MARGIN, quote_token, note_amount, 0, owner, blinding, label)
    };
    assert(root_from_path(input, leaf_index, path) == root);
    assert(spent == nullifier(secret, input, leaf_index));
    if asp_root != 0 {
        assert(root_from_path(asp_leaf(label), asp_index, asp_path) == asp_root);
    }
}

global USDC: Field = 0x7e8;
global MKT: Field = 3;
global L: Field = 31;
global E: u128 = 60000000000;

/// A one-leaf tree holding `leaf`: its root and path.
fn single(leaf: Field) -> (Field, [Field; DEPTH]) {
    let z = luminary::zeros();
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [leaf], 1);
    let mut path = [0; DEPTH];
    for i in 0..DEPTH {
        path[i] = z[i];
    }
    (root, path)
}

fn open(long: bool, note_amount: u128, margin: u128, order_label: Field) {
    let owner = owner_pub(42);
    let input = note2(KIND_MARGIN, USDC, note_amount, 0, owner, 77, L);
    let (root, path) = single(input);
    let change = note2(KIND_MARGIN, USDC, if note_amount >= margin { note_amount - margin } else { 0 }, 0, owner, 5, L);
    let c = order2(KIND_TICKET, owner, MKT, long, 500000, true, 61000000000, false, 0, margin, 99, order_label);
    main(
        42, L, 77, 0, path, note_amount, 5, long, 500000, 61000000000, margin, 0, [0, 0], 99, 0, [0; DEPTH], root,
        nullifier(42, input, 0), change, c, MKT, USDC, 1, false, false, 0, 0, 0, 1000000, 123,
    );
}

fn close_with(side: bool, bucket: u128, gen: u32) {
    let owner = owner_pub(42);
    let ticket = ticket_note(MKT, true, 500000, E, 3000000000, [7, 9], 180, 2, owner, 77, L);
    let (root, path) = single(ticket);
    let c = close_order(owner, MKT, true, 500000, E, 3000000000, [7, 9], 180, 2, 99, L);
    main(
        42, L, 77, 0, path, 0, 0, true, 500000, 0, 3000000000, E, [7, 9], 99, 0, [0; DEPTH], root, nullifier(42, ticket, 0),
        0, c, MKT, USDC, 1, true, side, bucket, gen, 0, 1000000, 123,
    );
}

#[test]
fn opens_a_long_from_a_margin_note() {
    open(true, 5000000000, 3000000000, L);
}

#[test]
fn opens_a_short() {
    open(false, 3000000000, 3000000000, L);
}

#[test(should_fail)]
fn cannot_lock_more_margin_than_the_note() {
    open(true, 2999999999, 3000000000, L);
}

#[test(should_fail)]
fn the_order_keeps_the_label() {
    open(true, 5000000000, 3000000000, 9999);
}

#[test(should_fail)]
fn margin_has_a_minimum() {
    open(true, 5000000000, 999999, L);
}

#[test]
fn closes_a_ticket_with_its_bucket_public() {
    close_with(true, 180, 2);
}

#[test(should_fail)]
fn a_close_shows_its_true_side() {
    close_with(false, 180, 2);
}

#[test(should_fail)]
fn a_close_shows_its_true_bucket() {
    close_with(true, 181, 2);
}

#[test(should_fail)]
fn a_close_shows_its_true_generation() {
    close_with(true, 180, 3);
}

#[test(should_fail)]
fn a_margin_note_cannot_pass_as_a_ticket() {
    // the same fields as a margin note: the root holds no Ticket note
    let owner = owner_pub(42);
    let fake = note2(KIND_MARGIN, MKT, 3000000000, 0, owner, 77, L);
    let (root, path) = single(fake);
    let c = close_order(owner, MKT, true, 500000, E, 3000000000, [7, 9], 180, 2, 99, L);
    main(
        42, L, 77, 0, path, 0, 0, true, 500000, 0, 3000000000, E, [7, 9], 99, 0, [0; DEPTH], root, nullifier(42, fake, 0), 0,
        c, MKT, USDC, 1, true, true, 180, 2, 0, 1000000, 123,
    );
}

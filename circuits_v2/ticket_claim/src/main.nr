// TicketClaimProof: the owner of a liquidated position (a Capped Ticket or a perp whose bucket generation was
// liquidated) takes what was left of it: its value at the recorded liquidation price and funding indexes, never below
// zero, as a margin note. The pool supplies the liquidation record of the position's (side, bucket, generation). The
// payout and the position's margin are public, so the settlement buffer and the surplus can account for it.
use luminary::{DEPTH, nullifier, owner_pub, root_from_path};
use luminary_v2::{KIND_MARGIN, note2};
use luminary_v2::tickets::{ticket_note, ticket_value};

fn main(
    secret: Field,
    label: Field,
    blinding: Field,
    leaf_index: u32,
    path: [Field; DEPTH],
    long: bool,
    qty: u128,
    entry_px: u128,
    margin: u128,
    paid0: [u128; 2],
    out_blinding: Field,
    root: pub Field,
    spent: pub Field,
    payout_note: pub Field,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    side: pub bool,
    bucket: pub u128,
    gen: pub u32,
    liq_px: pub u128,
    liq_paid: pub [u128; 2],
    payout: pub u128,
    released: pub u128,
) {
    let owner = owner_pub(secret);
    let position = ticket_note(market, long, qty, entry_px, margin, paid0, bucket, gen, owner, blinding, label);
    assert(root_from_path(position, leaf_index, path) == root);
    assert(spent == nullifier(secret, position, leaf_index));
    assert(side == long);
    assert(released == margin);
    assert(payout == ticket_value(long, qty, entry_px, margin, paid0, liq_px, liq_paid));
    assert(payout_note == note2(KIND_MARGIN, quote_token, payout * quote_unit, 0, owner, out_blinding, label));
}

global USDC: Field = 0x7e8;
global MKT: Field = 4;
global L: Field = 31;
global E: u128 = 60000000000;

fn single(leaf: Field) -> (Field, [Field; DEPTH]) {
    let z = luminary::zeros();
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [leaf], 1);
    let mut path = [0; DEPTH];
    for i in 0..DEPTH {
        path[i] = z[i];
    }
    (root, path)
}

/// A 10x perp long from $60,000 (0.5 BTC, $3,000) in bucket 182, liquidated at $54,600 with funding (10, 20).
fn claim(liq_px: u128, payout: u128, released: u128, side: bool) {
    let owner = owner_pub(42);
    let position = ticket_note(MKT, true, 500000, E, 3000000000, [0, 0], 182, 0, owner, 77, L);
    let (root, path) = single(position);
    let note = note2(KIND_MARGIN, USDC, payout, 0, owner, 5, L);
    main(
        42, L, 77, 0, path, true, 500000, E, 3000000000, [0, 0], 5, root, nullifier(42, position, 0), note, MKT, USDC, 1, side,
        182, 0, liq_px, [10, 20], payout, released,
    );
}

#[test]
fn the_owner_takes_the_remainder_at_the_liquidation_price() {
    // 3,000 − 0.5 · 5,400 = $300, less 0.5 · $0.00001 of funding, rounded up: $299.999995
    claim(54600000000, ticket_value(true, 500000, E, 3000000000, [0, 0], 54600000000, [10, 20]), 3000000000, true);
}

#[test]
fn a_ticket_past_zero_claims_nothing() {
    claim(50000000000, 0, 3000000000, true);
}

#[test(should_fail)]
fn the_payout_is_the_value_at_the_recorded_price() {
    claim(54600000000, 300000000, 3000000000, true);
}

#[test(should_fail)]
fn the_whole_margin_is_released() {
    claim(54600000000, ticket_value(true, 500000, E, 3000000000, [0, 0], 54600000000, [10, 20]), 2999999999, true);
}

#[test(should_fail)]
fn the_side_is_the_positions() {
    claim(54600000000, ticket_value(true, 500000, E, 3000000000, [0, 0], 54600000000, [10, 20]), 3000000000, false);
}

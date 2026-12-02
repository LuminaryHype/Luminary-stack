// TicketMarginProof: add margin to a position, or take some out (a perp or a Capped Ticket). The position note is
// spent and comes back with the new margin and the bucket that margin gives (a new liquidation level); its side, old
// bucket and generation, and new bucket and generation are public, so the pool can check the old one is alive and the
// new one current.
//   add    (add = true)  — spends a margin note of the same label and returns its change.
//   remove (add = false) — pays the amount out as a margin note. What stays must keep the position within the market's
//                          leverage on its equity at the reference (`ref_px`, which the pool checks against the live
//                          price), and its new liquidation level at least two grid steps from the reference.
// Moving margin between a note and a position moves no tokens: the pool's cash is unchanged.
use luminary::{DEPTH, asp_leaf, nullifier, owner_pub, root_from_path};
use luminary_v2::{KIND_MARGIN, note2};
use luminary_v2::tickets::{liq_bucket, liq_level, ticket_note, ticket_value, within_leverage};

global MAX_MARGIN: u128 = 0x10000000000000000; // 2^64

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
    amount: u128, // quote micro-units added or taken out
    note_amount: u128, // add: the margin note's amount (base units)
    note_blinding: Field,
    note_index: u32,
    note_path: [Field; DEPTH],
    out_blinding: Field, // add: the change; remove: the margin paid out
    new_blinding: Field,
    asp_index: u32,
    asp_path: [Field; DEPTH],
    root: pub Field,
    spent: pub Field,
    spent_margin: pub Field, // add only; 0 for a removal
    new_position: pub Field,
    margin_out: pub Field,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    add: pub bool,
    side: pub bool,
    old_bucket: pub u128,
    old_gen: pub u32,
    new_bucket: pub u128,
    new_gen: pub u32,
    ref_px: pub u128,
    step: pub u128,
    mm_bps: pub u128,
    max_lev_x10: pub u128,
    paid: pub [u128; 2],
    asp_root: pub Field,
) {
    let owner = owner_pub(secret);
    let position = ticket_note(market, long, qty, entry_px, margin, paid0, old_bucket, old_gen, owner, blinding, label);
    assert(root_from_path(position, leaf_index, path) == root);
    assert(spent == nullifier(secret, position, leaf_index));
    assert(side == long);
    assert(amount > 0);

    let new_margin = if add {
        let input = note2(KIND_MARGIN, quote_token, note_amount, 0, owner, note_blinding, label);
        assert(root_from_path(input, note_index, note_path) == root);
        assert(spent_margin == nullifier(secret, input, note_index));
        assert(spent_margin != spent);
        assert(amount * quote_unit <= note_amount);
        assert(margin_out == note2(KIND_MARGIN, quote_token, note_amount - amount * quote_unit, 0, owner, out_blinding, label));
        if asp_root != 0 {
            assert(root_from_path(asp_leaf(label), asp_index, asp_path) == asp_root);
        }
        margin + amount
    } else {
        assert(spent_margin == 0);
        assert(amount < margin);
        let left = margin - amount;
        let equity = ticket_value(long, qty, entry_px, left, paid0, ref_px, paid);
        assert(within_leverage(qty, ref_px, equity, max_lev_x10));
        let level = liq_level(long, qty, entry_px, left, mm_bps);
        assert(if long { level + 2 * step <= ref_px } else { level >= ref_px + 2 * step });
        assert(margin_out == note2(KIND_MARGIN, quote_token, amount * quote_unit, 0, owner, out_blinding, label));
        left
    };
    assert(new_margin < MAX_MARGIN);
    assert(new_bucket == liq_bucket(long, qty, entry_px, new_margin, step, mm_bps));
    assert(new_position == ticket_note(market, long, qty, entry_px, new_margin, paid0, new_bucket, new_gen, owner, new_blinding, label));
}

global USDC: Field = 0x7e8;
global MKT: Field = 4;
global L: Field = 31;
global E: u128 = 60000000000;
global STEP: u128 = 300000000;

/// A perp long (0.5 BTC from $60,000, $3,000 margin, 1% maintenance) and a $1,000 margin note, in one tree.
fn setup() -> (Field, [Field; DEPTH], [Field; DEPTH], Field, Field) {
    let owner = owner_pub(42);
    let position = ticket_note(MKT, true, 500000, E, 3000000000, [0, 0], 182, 0, owner, 77, L);
    let cash = note2(KIND_MARGIN, USDC, 1000000000, 0, owner, 88, L);
    let z = luminary::zeros();
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [position, cash], 2);
    let mut p0 = [0; DEPTH];
    let mut p1 = [0; DEPTH];
    for i in 1..DEPTH {
        p0[i] = z[i];
        p1[i] = z[i];
    }
    p0[0] = cash;
    p1[0] = position;
    (root, p0, p1, position, cash)
}

fn change(add: bool, amount: u128, ref_px: u128, new_gen: u32) {
    let (root, p0, p1, position, cash) = setup();
    let owner = owner_pub(42);
    let new_margin = if add { 3000000000 + amount } else { 3000000000 - amount };
    let b = liq_bucket(true, 500000, E, new_margin, STEP, 100);
    let out = if add { note2(KIND_MARGIN, USDC, 1000000000 - amount, 0, owner, 5, L) } else { note2(KIND_MARGIN, USDC, amount, 0, owner, 5, L) };
    main(
        42, L, 77, 0, p0, true, 500000, E, 3000000000, [0, 0], amount, 1000000000, 88, 1, p1, 5, 6, 0, [0; DEPTH], root,
        nullifier(42, position, 0), if add { nullifier(42, cash, 1) } else { 0 },
        ticket_note(MKT, true, 500000, E, new_margin, [0, 0], b, new_gen, owner, 6, L), out, MKT, USDC, 1, add, true, 182,
        0, b, new_gen, ref_px, STEP, 100, 100, [0, 0], 0,
    );
}

#[test]
fn adding_margin_moves_the_liquidation_level_away() {
    change(true, 1000000000, E, 0);
    let before = liq_bucket(true, 500000, E, 3000000000, STEP, 100);
    let after = liq_bucket(true, 500000, E, 4000000000, STEP, 100);
    assert(after < before);
}

#[test]
fn the_new_position_takes_the_current_generation() {
    change(true, 500000000, E, 3); // its new bucket was liquidated three times before: it joins generation 3
}

#[test]
fn some_margin_can_come_out_of_a_winning_position() {
    change(false, 1000000000, 64000000000, 0); // up $2,000: $2,000 left is $4,000 of equity on $32,000 (8x)
}

#[test(should_fail)]
fn not_past_the_cap_even_when_winning() {
    change(false, 2600000000, 64000000000, 0); // $400 left: $2,400 of equity on $32,000 is 13x
}

#[test(should_fail)]
fn cannot_add_more_than_the_note() {
    change(true, 1000000001, E, 0);
}

#[test(should_fail)]
fn cannot_take_out_past_the_leverage_cap() {
    change(false, 1, E, 0); // already at 10x on $3,000 at $60,000
}

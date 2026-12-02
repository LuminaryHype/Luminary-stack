// OutcomeOrderProof: a sealed order in an outcome call. A buy of either side spends a margin (quote) note and locks
// `lock` quote micro-units of it; a sell spends an Outcome note of that side and locks its `qty` shares. The rest comes
// back as change of the same kind. Side and direction stay private (the change hides its kind). Labels carry over; with
// `asp_root` != 0 the label is proven in the association set.
use luminary::{DEPTH, asp_leaf, nullifier, owner_pub, root_from_path};
use luminary_v2::{KIND_MARGIN, note2};
use luminary_v2::outcome::{outcome_note, outcome_order};

global MAX_QTY: u128 = 0x1000000000000; // 2^48 shares
global MAX_LOCK: u128 = 0x10000000000000000; // 2^64 quote micro-units
global ONE: u128 = 1000000; // a share pays at most 1 USDC: prices are micro-USD per share in [0, ONE]

fn main(
    secret: Field,
    label: Field,
    blinding: Field,
    leaf_index: u32,
    path: [Field; DEPTH],
    note_amount: u128, // the spent note: quote base units (buy) or shares (sell)
    change_blinding: Field,
    side: u32,
    buy: bool,
    qty: u128,
    has_limit: bool,
    limit: u128,
    lock: u128,
    salt: Field,
    asp_index: u32,
    asp_path: [Field; DEPTH],
    root: pub Field,
    spent: pub Field,
    change: pub Field,
    commitment: pub Field,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    asp_root: pub Field,
    min_amount: pub [u128; 2], // [buy quote micro-units, sell shares]
) {
    let owner = owner_pub(secret);
    assert(side < 2);
    assert((qty > 0) & (qty < MAX_QTY) & (limit <= ONE));
    assert(has_limit | (limit == 0));
    let (input, rest) = if buy {
        assert((lock >= min_amount[0]) & (lock < MAX_LOCK));
        let locked = lock * quote_unit;
        assert(locked <= note_amount);
        (
            note2(KIND_MARGIN, quote_token, note_amount, 0, owner, blinding, label),
            note2(KIND_MARGIN, quote_token, note_amount - locked, 0, owner, change_blinding, label),
        )
    } else {
        assert((lock == qty) & (qty >= min_amount[1]) & (qty <= note_amount));
        (
            outcome_note(market, side, note_amount, owner, blinding, label),
            outcome_note(market, side, note_amount - qty, owner, change_blinding, label),
        )
    };
    assert(root_from_path(input, leaf_index, path) == root);
    assert(spent == nullifier(secret, input, leaf_index));
    assert(change == rest);
    assert(commitment == outcome_order(owner, market, side, buy, qty, has_limit, limit, lock, salt, label));
    if asp_root != 0 {
        assert(root_from_path(asp_leaf(label), asp_index, asp_path) == asp_root);
    }
}

global USDC: Field = 0x7e8;
global MKT: Field = 6;
global L: Field = 31;

fn single(leaf: Field) -> (Field, [Field; DEPTH]) {
    let z = luminary::zeros();
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [leaf], 1);
    let mut path = [0; DEPTH];
    for i in 0..DEPTH {
        path[i] = z[i];
    }
    (root, path)
}

fn place(buy: bool, side: u32, note_amount: u128, qty: u128, lock: u128, order_label: Field) {
    let owner = owner_pub(42);
    let input = if buy { note2(KIND_MARGIN, USDC, note_amount, 0, owner, 77, L) } else { outcome_note(MKT, side, note_amount, owner, 77, L) };
    let (root, path) = single(input);
    let used = if buy { lock } else { qty };
    let left = if note_amount >= used { note_amount - used } else { 0 };
    let change = if buy { note2(KIND_MARGIN, USDC, left, 0, owner, 5, L) } else { outcome_note(MKT, side, left, owner, 5, L) };
    main(
        42, L, 77, 0, path, note_amount, 5, side, buy, qty, true, 400000, lock, 99, 0, [0; DEPTH], root, nullifier(42, input, 0),
        change, outcome_order(owner, MKT, side, buy, qty, true, 400000, lock, 99, order_label), MKT, USDC, 1, 0, [10000000, 1],
    );
}

#[test]
fn buys_no_from_a_margin_note() {
    place(true, 1, 50000000, 40, 20000000, L);
}

#[test]
fn sells_yes_from_an_outcome_note() {
    place(false, 0, 100, 40, 40, L);
}

#[test(should_fail)]
fn a_sell_locks_its_shares() {
    place(false, 0, 100, 40, 39, L);
}

#[test(should_fail)]
fn cannot_sell_more_shares_than_the_note() {
    place(false, 1, 30, 40, 40, L);
}

#[test(should_fail)]
fn the_order_keeps_the_label() {
    place(true, 0, 50000000, 40, 20000000, 9999);
}

#[test(should_fail)]
fn a_buy_has_a_minimum() {
    place(true, 0, 50000000, 40, 9999999, L);
}

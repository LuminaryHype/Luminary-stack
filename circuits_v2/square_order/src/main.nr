// SquareOrderProof: a sealed mint or redemption in a Square call. A mint spends a margin note and locks `amount` quote
// micro-units of it; a redemption spends a Square note and locks `amount` note micro-units. The rest comes back as
// change of the same kind. Which one it is stays private (the change hides its kind). Labels carry over; with
// `asp_root` != 0 the label is proven in the association set.
use luminary::{DEPTH, asp_leaf, nullifier, owner_pub, root_from_path};
use luminary_v2::{KIND_MARGIN, note2};
use luminary_v2::square::{square_note, square_order};

global MAX_AMOUNT: u128 = 0x10000000000000000; // 2^64
global MAX_PRICE: u128 = 0x10000000000000000; // 2^64 micro-USD per note

fn main(
    secret: Field,
    label: Field,
    blinding: Field,
    leaf_index: u32,
    path: [Field; DEPTH],
    note_amount: u128, // the spent note: quote base units (mint) or note micro-units (redemption)
    change_blinding: Field,
    mint: bool,
    amount: u128,
    limit: u128,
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
    min_amount: pub [u128; 2], // [mint quote micro-units, redemption note micro-units]
) {
    let owner = owner_pub(secret);
    assert((amount > 0) & (amount < MAX_AMOUNT) & (limit < MAX_PRICE));
    assert(amount >= (if mint { min_amount[0] } else { min_amount[1] }));
    let (input, rest) = if mint {
        let locked = amount * quote_unit;
        assert(locked <= note_amount);
        (
            note2(KIND_MARGIN, quote_token, note_amount, 0, owner, blinding, label),
            note2(KIND_MARGIN, quote_token, note_amount - locked, 0, owner, change_blinding, label),
        )
    } else {
        assert(amount <= note_amount);
        (square_note(market, note_amount, owner, blinding, label), square_note(market, note_amount - amount, owner, change_blinding, label))
    };
    assert(root_from_path(input, leaf_index, path) == root);
    assert(spent == nullifier(secret, input, leaf_index));
    assert(change == rest);
    assert(commitment == square_order(owner, market, mint, amount, limit, salt, label));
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

fn place(mint: bool, note_amount: u128, amount: u128, order_label: Field) {
    let owner = owner_pub(42);
    let input = if mint { note2(KIND_MARGIN, USDC, note_amount, 0, owner, 77, L) } else { square_note(MKT, note_amount, owner, 77, L) };
    let (root, path) = single(input);
    let left = if note_amount >= amount { note_amount - amount } else { 0 };
    let change = if mint { note2(KIND_MARGIN, USDC, left, 0, owner, 5, L) } else { square_note(MKT, left, owner, 5, L) };
    main(
        42, L, 77, 0, path, note_amount, 5, mint, amount, 70000000000, 99, 0, [0; DEPTH], root, nullifier(42, input, 0),
        change, square_order(owner, MKT, mint, amount, 70000000000, 99, order_label), MKT, USDC, 1, 0, [25000000, 1000],
    );
}

#[test]
fn mints_from_a_margin_note() {
    place(true, 100000000, 60000000, L);
}

#[test]
fn redeems_from_a_square_note() {
    place(false, 3000000, 1000000, L);
}

#[test(should_fail)]
fn cannot_lock_more_than_the_note() {
    place(true, 100000000, 100000001, L);
}

#[test(should_fail)]
fn the_order_keeps_the_label() {
    place(false, 3000000, 1000000, 9999);
}

#[test(should_fail)]
fn a_mint_has_a_minimum() {
    place(true, 100000000, 24999999, L);
}

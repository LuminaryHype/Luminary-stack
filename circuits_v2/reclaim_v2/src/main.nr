// ReclaimProof V2: V1's reclaim over V2 orders. An order's owner takes the lock back as an asset note: a cancel while
// its call is still collecting, a reclaim once the call was voided or abandoned, or one its settlement left out. Only
// the owner (owner key), only once (order nullifier), only the lock the order committed to, under the order's label.
// The side stays private: the refund note hides whether it holds the quote token or the asset.
use luminary::{blind, order_nullifier, owner_pub};
use luminary_v2::{KIND_ASSET, note2, order2};

fn main(
    secret: Field,
    label: Field,
    buy: bool,
    qty: u128,
    has_limit: bool,
    limit_usd: u128,
    roll: bool,
    rolls_left: u32,
    lock: u128,
    salt: Field,
    asset: pub Field,
    unit: pub u128,
    quote_token: pub Field,
    quote_unit: pub u128,
    commitment: pub Field,
    spent: pub Field,
    refund: pub Field,
) {
    let owner = owner_pub(secret);
    assert(commitment == order2(KIND_ASSET, owner, asset, buy, qty, has_limit, limit_usd, roll, rolls_left, lock, salt, label));
    assert(spent == order_nullifier(secret, commitment));
    let back = if buy {
        note2(KIND_ASSET, quote_token, lock * quote_unit, 0, owner, blind(salt, 3), label)
    } else {
        note2(KIND_ASSET, asset, lock * unit, 0, owner, blind(salt, 3), label)
    };
    assert(refund == back);
}

global UETH: Field = 0xc9f9;
global TQ: Field = 0x7e;
global UNIT: u128 = 1000000000000;
global A: Field = 0; // KIND_ASSET

fn buy_order(owner: Field) -> Field {
    order2(A, owner, UETH, true, 3000000, false, 0, true, 11, 800000000, 5555, 7)
}

#[test]
fn owner_reclaims_a_buy_lock() {
    let owner = owner_pub(42);
    let c = buy_order(owner);
    let refund = note2(A, TQ, 800000000, 0, owner, blind(5555, 3), 7);
    main(42, 7, true, 3000000, false, 0, true, 11, 800000000, 5555, UETH, UNIT, TQ, 1, c, order_nullifier(42, c), refund);
}

#[test]
fn owner_reclaims_a_sell_lock() {
    let owner = owner_pub(42);
    let c = order2(A, owner, UETH, false, 2000000, false, 0, false, 0, 2000000, 6666, 7);
    let refund = note2(A, UETH, 2000000 * UNIT, 0, owner, blind(6666, 3), 7);
    main(42, 7, false, 2000000, false, 0, false, 0, 2000000, 6666, UETH, UNIT, TQ, 1, c, order_nullifier(42, c), refund);
}

#[test(should_fail)]
fn a_buy_refund_is_in_the_quote() {
    let owner = owner_pub(42);
    let c = buy_order(owner);
    let refund = note2(A, 0, 800000000, 0, owner, blind(5555, 3), 7);
    main(42, 7, true, 3000000, false, 0, true, 11, 800000000, 5555, UETH, UNIT, TQ, 1, c, order_nullifier(42, c), refund);
}

#[test(should_fail)]
fn the_refund_keeps_the_label() {
    let owner = owner_pub(42);
    let c = buy_order(owner);
    let refund = note2(A, TQ, 800000000, 0, owner, blind(5555, 3), 8);
    main(42, 7, true, 3000000, false, 0, true, 11, 800000000, 5555, UETH, UNIT, TQ, 1, c, order_nullifier(42, c), refund);
}

#[test(should_fail)]
fn the_refund_is_an_asset_note() {
    let owner = owner_pub(42);
    let c = buy_order(owner);
    let refund = note2(1, TQ, 800000000, 0, owner, blind(5555, 3), 7); // a margin note
    main(42, 7, true, 3000000, false, 0, true, 11, 800000000, 5555, UETH, UNIT, TQ, 1, c, order_nullifier(42, c), refund);
}

#[test(should_fail)]
fn another_key_cannot_reclaim() {
    let c = buy_order(owner_pub(42));
    let refund = note2(A, TQ, 800000000, 0, owner_pub(43), blind(5555, 3), 7);
    main(43, 7, true, 3000000, false, 0, true, 11, 800000000, 5555, UETH, UNIT, TQ, 1, c, order_nullifier(43, c), refund);
}

#[test(should_fail)]
fn a_v1_order_cannot_be_reclaimed_here() {
    let owner = owner_pub(42);
    let c = luminary::order(owner, UETH, true, 3000000, false, 0, true, 11, 800000000, 5555, 7, luminary::PLAIN);
    let refund = note2(A, TQ, 800000000, 0, owner, blind(5555, 3), 7);
    main(42, 7, true, 3000000, false, 0, true, 11, 800000000, 5555, UETH, UNIT, TQ, 1, c, order_nullifier(42, c), refund);
}

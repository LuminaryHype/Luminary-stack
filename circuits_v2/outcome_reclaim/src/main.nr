// OutcomeReclaimProof: an order's owner takes it back from an outcome call (a cancel while collecting, or a reclaim once
// the call was voided or abandoned): a buy returns its quote, a sell its shares. Only the owner, only once.
use luminary::{blind, order_nullifier, owner_pub};
use luminary_v2::outcome::{locked_note, outcome_order};

fn main(
    secret: Field,
    label: Field,
    side: u32,
    buy: bool,
    qty: u128,
    has_limit: bool,
    limit: u128,
    lock: u128,
    salt: Field,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    commitment: pub Field,
    spent: pub Field,
    refund: pub Field,
) {
    let owner = owner_pub(secret);
    assert(side < 2);
    assert(commitment == outcome_order(owner, market, side, buy, qty, has_limit, limit, lock, salt, label));
    assert(spent == order_nullifier(secret, commitment));
    assert(refund == locked_note(buy, market, side, quote_token, quote_unit, lock, owner, blind(salt, 3), label));
}

#[test]
fn a_buy_returns_its_quote_and_a_sell_its_shares() {
    let owner = owner_pub(42);
    for buy in [true, false] {
        let lock = if buy { 20000000 } else { 40 };
        let c = outcome_order(owner, 6, 1, buy, 40, true, 400000, lock, 99, 7);
        main(
            42, 7, 1, buy, 40, true, 400000, lock, 99, 6, 0x7e8, 1, c, order_nullifier(42, c),
            locked_note(buy, 6, 1, 0x7e8, 1, lock, owner, blind(99, 3), 7),
        );
    }
}

#[test(should_fail)]
fn a_sell_cannot_come_back_as_the_other_side() {
    let owner = owner_pub(42);
    let c = outcome_order(owner, 6, 1, false, 40, true, 400000, 40, 99, 7);
    main(42, 7, 1, false, 40, true, 400000, 40, 99, 6, 0x7e8, 1, c, order_nullifier(42, c), locked_note(false, 6, 0, 0x7e8, 1, 40, owner, blind(99, 3), 7));
}

#[test(should_fail)]
fn another_key_cannot_reclaim() {
    let c = outcome_order(owner_pub(42), 6, 0, true, 40, true, 400000, 20000000, 99, 7);
    main(
        43, 7, 0, true, 40, true, 400000, 20000000, 99, 6, 0x7e8, 1, c, order_nullifier(43, c),
        locked_note(true, 6, 0, 0x7e8, 1, 20000000, owner_pub(43), blind(99, 3), 7),
    );
}

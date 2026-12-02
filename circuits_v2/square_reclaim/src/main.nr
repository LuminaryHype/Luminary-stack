// SquareReclaimProof: an order's owner takes it back from a Square call (a cancel while collecting, or a reclaim once the
// call was voided or abandoned): a mint returns its quote, a redemption its notes. Only the owner, only once.
use luminary::{blind, order_nullifier, owner_pub};
use luminary_v2::square::{locked_note, square_order};

fn main(
    secret: Field,
    label: Field,
    mint: bool,
    amount: u128,
    limit: u128,
    salt: Field,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    commitment: pub Field,
    spent: pub Field,
    refund: pub Field,
) {
    let owner = owner_pub(secret);
    assert(commitment == square_order(owner, market, mint, amount, limit, salt, label));
    assert(spent == order_nullifier(secret, commitment));
    assert(refund == locked_note(mint, market, quote_token, quote_unit, amount, owner, blind(salt, 3), label));
}

#[test]
fn a_mint_returns_its_quote_and_a_redemption_its_notes() {
    let owner = owner_pub(42);
    for mint in [true, false] {
        let c = square_order(owner, 6, mint, 1000000, 0, 99, 7);
        main(42, 7, mint, 1000000, 0, 99, 6, 0x7e8, 1, c, order_nullifier(42, c), locked_note(mint, 6, 0x7e8, 1, 1000000, owner, blind(99, 3), 7));
    }
}

#[test(should_fail)]
fn a_redemption_cannot_come_back_as_quote() {
    let owner = owner_pub(42);
    let c = square_order(owner, 6, false, 1000000, 0, 99, 7);
    main(42, 7, false, 1000000, 0, 99, 6, 0x7e8, 1, c, order_nullifier(42, c), locked_note(true, 6, 0x7e8, 1, 1000000, owner, blind(99, 3), 7));
}

#[test(should_fail)]
fn another_key_cannot_reclaim() {
    let c = square_order(owner_pub(42), 6, true, 1000000, 0, 99, 7);
    main(43, 7, true, 1000000, 0, 99, 6, 0x7e8, 1, c, order_nullifier(43, c), locked_note(true, 6, 0x7e8, 1, 1000000, owner_pub(43), blind(99, 3), 7));
}

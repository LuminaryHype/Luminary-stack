// Square Notes in a pool: a Square note is note2(KIND_SQUARE, market, units, 0, owner, blinding, label) (units in
// micro-units, 1e6 = one note; every note of a market is worth the same, so `aux` is 0). Notes are minted and redeemed in
// sealed calls at the value SquareVault pins: an order is
//   order = Poseidon2(TAG_SQUARE_ORDER, owner, market, mint, amount, limit, salt, label)
// a mint locking `amount` quote micro-units (no worse than `limit` micro-USD per note), a redemption locking `amount`
// note micro-units (no less than `limit` per note).
use crate::{KIND_MARGIN, KIND_SQUARE, note2};
use poseidon::poseidon2::Poseidon2;

global TAG_SQUARE_ORDER: Field = 16;

pub fn square_order(owner: Field, market: Field, mint: bool, amount: u128, limit: u128, salt: Field, label: Field) -> Field {
    Poseidon2::hash([TAG_SQUARE_ORDER, owner, market, mint as Field, amount as Field, limit as Field, salt, label], 8)
}

pub fn square_note(market: Field, units: u128, owner: Field, blinding: Field, label: Field) -> Field {
    note2(KIND_SQUARE, market, units, 0, owner, blinding, label)
}

/// What an order locks, as a note: quote for a mint, notes for a redemption (a refund or a cancel returns it).
pub fn locked_note(mint: bool, market: Field, quote_token: Field, quote_unit: u128, amount: u128, owner: Field, blinding: Field, label: Field) -> Field {
    if mint {
        note2(KIND_MARGIN, quote_token, amount * quote_unit, 0, owner, blinding, label)
    } else {
        square_note(market, amount, owner, blinding, label)
    }
}

#[test]
fn mint_and_redeem_orders_differ() {
    assert(square_order(1, 6, true, 100, 5, 7, 9) != square_order(1, 6, false, 100, 5, 7, 9));
    assert(square_note(6, 100, 1, 2, 3) != note2(KIND_MARGIN, 6, 100, 0, 1, 2, 3));
}

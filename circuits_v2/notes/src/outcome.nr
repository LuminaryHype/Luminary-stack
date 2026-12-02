// Outcome claims in a pool: an Outcome note is note2(KIND_OUTCOME, market, shares, side, owner, blinding, label), a claim
// on `shares` whole outcome shares of one side (0 = YES, 1 = NO) of a MarketRegistry outcome market, backed one for one by
// the shares OutcomeDesk holds on HyperCore. Orders are order2 orders of KIND_OUTCOME on the side's own asset id
// (market · 2 + side), never rolling: a buy locks quote micro-units, a sell locks its shares (lock = qty).
use crate::{KIND_MARGIN, KIND_OUTCOME, note2, order2};

pub global YES: u32 = 0;
pub global NO: u32 = 1;

pub fn outcome_asset(market: Field, side: u32) -> Field {
    market * 2 + side as Field
}

pub fn outcome_note(market: Field, side: u32, shares: u128, owner: Field, blinding: Field, label: Field) -> Field {
    note2(KIND_OUTCOME, market, shares, side as Field, owner, blinding, label)
}

pub fn outcome_order(
    owner: Field,
    market: Field,
    side: u32,
    buy: bool,
    qty: u128,
    has_limit: bool,
    limit: u128,
    lock: u128,
    salt: Field,
    label: Field,
) -> Field {
    order2(KIND_OUTCOME, owner, outcome_asset(market, side), buy, qty, has_limit, limit, false, 0, lock, salt, label)
}

/// What an order locks, as a note: quote for a buy, the side's shares for a sell (a refund or a cancel returns it).
pub fn locked_note(
    buy: bool,
    market: Field,
    side: u32,
    quote_token: Field,
    quote_unit: u128,
    lock: u128,
    owner: Field,
    blinding: Field,
    label: Field,
) -> Field {
    if buy {
        note2(KIND_MARGIN, quote_token, lock * quote_unit, 0, owner, blinding, label)
    } else {
        outcome_note(market, side, lock, owner, blinding, label)
    }
}

#[test]
fn sides_and_markets_differ() {
    assert(outcome_note(6, YES, 10, 1, 2, 3) != outcome_note(6, NO, 10, 1, 2, 3));
    assert(outcome_asset(6, NO) != outcome_asset(7, YES));
    assert(outcome_order(1, 6, YES, true, 10, true, 400000, 4000000, 9, 3) != outcome_order(1, 6, NO, true, 10, true, 400000, 4000000, 9, 3));
}

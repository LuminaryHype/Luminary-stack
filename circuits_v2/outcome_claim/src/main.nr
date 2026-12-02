// OutcomeClaimProof: once an outcome market is resolved, an Outcome note's shares become quote: `shares · pay[side]`
// quote micro-units (pay = what one share of each side pays, set by OutcomeDesk at resolution, HyperCore's settlement fee
// already taken off), as a margin note under the same label. The note is spent (nullifier), only by its owner.
use luminary::{DEPTH, nullifier, owner_pub, root_from_path};
use luminary_v2::{KIND_MARGIN, note2};
use luminary_v2::outcome::outcome_note;

global ONE: u128 = 1000000;

fn main(
    secret: Field,
    label: Field,
    blinding: Field,
    leaf_index: u32,
    path: [Field; DEPTH],
    side: u32,
    shares: u128,
    out_blinding: Field,
    root: pub Field,
    spent: pub Field,
    payout: pub Field,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    pay: pub [u128; 2], // quote micro-units one YES share and one NO share pay
) {
    let owner = owner_pub(secret);
    assert(side < 2);
    assert((pay[0] <= ONE) & (pay[1] <= ONE) & (shares < 0x1000000000000));
    let input = outcome_note(market, side, shares, owner, blinding, label);
    assert(root_from_path(input, leaf_index, path) == root);
    assert(spent == nullifier(secret, input, leaf_index));
    assert(payout == note2(KIND_MARGIN, quote_token, shares * pay[side] * quote_unit, 0, owner, out_blinding, label));
}

fn single(leaf: Field) -> (Field, [Field; DEPTH]) {
    let z = luminary::zeros();
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [leaf], 1);
    let mut path = [0; DEPTH];
    for i in 0..DEPTH {
        path[i] = z[i];
    }
    (root, path)
}

fn claim(side: u32, paid_side: u32, extra: u128) {
    let owner = owner_pub(42);
    let input = outcome_note(6, side, 40, owner, 77, 31);
    let (root, path) = single(input);
    let pay = [999000, 0];
    main(
        42, 31, 77, 0, path, side, 40, 8, root, nullifier(42, input, 0),
        note2(KIND_MARGIN, 0x7e8, 40 * pay[paid_side] + extra, 0, owner, 8, 31), 6, 0x7e8, 1, pay,
    );
}

#[test]
fn a_winning_share_pays_and_a_losing_one_pays_nothing() {
    claim(0, 0, 0);
    claim(1, 1, 0);
}

#[test(should_fail)]
fn a_loser_cannot_claim_the_winners_pay() {
    claim(1, 0, 0);
}

#[test(should_fail)]
fn the_payout_is_exact() {
    claim(0, 0, 1);
}

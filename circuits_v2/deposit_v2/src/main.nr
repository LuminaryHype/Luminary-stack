// DepositProof V2: `commitment` is a well-formed typed note holding exactly the deposited `asset` and `amount`, of the
// public `kind`, under the `label` the pool assigned to this deposit. Only value that arrives as tokens can be deposited:
// an asset note (spot) or a margin note (collateral for leveraged calls). Positions, tickets, Square Notes and outcome
// claims are created by their own circuits, never deposited. Owner key and blinding stay private.
use luminary_v2::{KIND_ASSET, KIND_MARGIN, KIND_POSITION, note2};

fn main(owner: Field, blinding: Field, commitment: pub Field, kind: pub Field, asset: pub Field, amount: pub u128, label: pub Field) {
    assert((kind == KIND_ASSET) | (kind == KIND_MARGIN));
    assert(commitment == note2(kind, asset, amount, 0, owner, blinding, label));
}

#[test]
fn an_asset_note_under_its_label() {
    main(7, 9, note2(KIND_ASSET, 3, 1000, 0, 7, 9, 12345), KIND_ASSET, 3, 1000, 12345);
}

#[test]
fn a_margin_note() {
    main(7, 9, note2(KIND_MARGIN, 3, 1000, 0, 7, 9, 12345), KIND_MARGIN, 3, 1000, 12345);
}

#[test(should_fail)]
fn a_position_cannot_be_deposited() {
    main(7, 9, note2(KIND_POSITION, 3, 1000, 0, 7, 9, 12345), KIND_POSITION, 3, 1000, 12345);
}

#[test(should_fail)]
fn the_kind_is_bound() {
    main(7, 9, note2(KIND_MARGIN, 3, 1000, 0, 7, 9, 12345), KIND_ASSET, 3, 1000, 12345);
}

#[test(should_fail)]
fn the_amount_is_bound() {
    main(7, 9, note2(KIND_ASSET, 3, 1000, 0, 7, 9, 12345), KIND_ASSET, 3, 1001, 12345);
}

#[test(should_fail)]
fn the_label_is_bound() {
    main(7, 9, note2(KIND_ASSET, 3, 1000, 0, 7, 9, 12345), KIND_ASSET, 3, 1000, 12346);
}

#[test(should_fail)]
fn aux_must_be_zero() {
    main(7, 9, note2(KIND_ASSET, 3, 1000, 5, 7, 9, 12345), KIND_ASSET, 3, 1000, 12345);
}

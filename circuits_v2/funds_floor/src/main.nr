// Proof of funds (V2): "I hold at least `floor` of `asset` in the pool", for an RFQ counterparty, revealing neither the
// balance nor which notes. Up to two fungible notes (asset or margin) of one asset, owned by the prover, in the tree at
// `root`, summing to at least `floor`. Their nullifiers are public so the counterparty checks on chain that neither is
// spent (PoolV2.spent) and that `root` is known (PoolV2.knownRoot); `context` binds the proof to the counterparty's
// session, so it cannot be shown to anyone else. Verified off chain in the counterparty's browser: no contract.
// Limits: the notes can still be spent after the proof (it proves funds at that root, not a reservation; the block's
// own lock at acceptance binds), and a counterparty who keeps the nullifiers sees when those notes are later spent.
use luminary::{DEPTH, nullifier, owner_pub, root_from_path};
use luminary_v2::{fungible, note2};

fn main(
    secret: Field,
    labels: [Field; 2],
    amounts: [u128; 2],
    blindings: [Field; 2],
    indexes: [u32; 2],
    paths: [[Field; DEPTH]; 2],
    root: pub Field,
    kind: pub Field,
    asset: pub Field,
    floor: pub u128,
    spent: pub [Field; 2],
    context: pub Field,
) {
    assert(fungible(kind));
    let owner = owner_pub(secret);
    let mut total: u128 = 0;
    for i in 0..2 {
        let commitment = note2(kind, asset, amounts[i], 0, owner, blindings[i], labels[i]);
        if amounts[i] != 0 {
            assert(root_from_path(commitment, indexes[i], paths[i]) == root);
        }
        assert(spent[i] == nullifier(secret, commitment, indexes[i]));
        total += amounts[i];
    }
    assert(spent[0] != spent[1]); // one note cannot count twice
    assert(total >= floor);
    let _ = context;
}

global USDC: Field = 0x7e8;

fn n(owner: Field, amount: u128, blinding: Field, label: Field) -> Field {
    note2(0, USDC, amount, 0, owner, blinding, label)
}

/// Tree [someone else's note, 500 USDC, 300 USDC], the last two owned by secret 42: root and the two paths.
fn tree() -> (Field, [Field; DEPTH], [Field; DEPTH], Field, Field) {
    let z = luminary::zeros();
    let other = n(123, 5000, 9, 1);
    let a = n(owner_pub(42), 500, 77, 31);
    let b = n(owner_pub(42), 300, 78, 32);
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [other, a, b], 3);
    let mut pa = [0; DEPTH];
    let mut pb = [0; DEPTH];
    for i in 1..DEPTH {
        pa[i] = z[i];
        pb[i] = z[i];
    }
    pa[0] = other;
    pa[1] = luminary::node(b, z[0]);
    pb[0] = z[0];
    pb[1] = luminary::node(other, a);
    (root, pa, pb, a, b)
}

fn prove(secret: Field, floor: u128, amounts: [u128; 2]) {
    let (root, pa, pb, a, b) = tree();
    main(
        secret, [31, 32], amounts, [77, 78], [1, 2], [pa, pb], root, 0, USDC, floor,
        [nullifier(secret, a, 1), nullifier(secret, b, 2)], 99,
    );
}

#[test]
fn two_notes_cover_the_floor() {
    prove(42, 800, [500, 300]);
}

#[test]
fn one_note_and_a_dummy_cover_a_lower_floor() {
    let (root, pa, _, a, _) = tree();
    let dummy = n(owner_pub(42), 0, 5, 0);
    main(42, [31, 0], [500, 0], [77, 5], [1, 0], [pa, [0; DEPTH]], root, 0, USDC, 450, [nullifier(42, a, 1), nullifier(42, dummy, 0)], 99);
}

#[test(should_fail)]
fn the_floor_cannot_exceed_the_notes() {
    prove(42, 801, [500, 300]);
}

#[test(should_fail)]
fn someone_elses_notes_do_not_count() {
    prove(43, 800, [500, 300]);
}

#[test(should_fail)]
fn an_amount_cannot_be_inflated() {
    prove(42, 900, [600, 300]);
}

#[test(should_fail)]
fn one_note_cannot_count_twice() {
    let (root, pa, _, a, _) = tree();
    main(42, [31, 31], [500, 500], [77, 77], [1, 1], [pa, pa], root, 0, USDC, 1000, [nullifier(42, a, 1), nullifier(42, a, 1)], 99);
}

#[test(should_fail)]
fn a_position_is_not_funds() {
    let (root, pa, pb, a, b) = tree();
    main(42, [31, 32], [500, 300], [77, 78], [1, 2], [pa, pb], root, 2, USDC, 800, [nullifier(42, a, 1), nullifier(42, b, 2)], 99);
}

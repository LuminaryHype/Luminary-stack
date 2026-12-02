// Statement (V2): "in this period I received at least `total` of `asset` from fills, over `count` fills", for an
// accountant, without listing the trades. Every settled call publishes its fill notes (the shard proofs' `fills`), so the
// fills of a period are public commitments anyone rebuilds from the chain into the period set (a Merkle tree, `period`).
// The prover shows up to 8 of them are notes it owns, of one asset, at distinct leaves, and states their sum. Bound to the
// accountant by `context`. Verified off chain: no contract.
// Limit: a floor, not a ceiling. Leaving fills out cannot be detected (the owner is hidden in each commitment), so it
// proves "at least"; the view-key grant (disclosure) is the complete record.
use luminary::{DEPTH, owner_pub, root_from_path};
use luminary_v2::{KIND_ASSET, note2};

global K: u32 = 8;

fn main(
    secret: Field,
    amounts: [u128; K],
    blindings: [Field; K],
    labels: [Field; K],
    indexes: [u32; K],
    paths: [[Field; DEPTH]; K],
    period: pub Field,
    asset: pub Field,
    total: pub u128,
    count: pub u32,
    context: pub Field,
) {
    let owner = owner_pub(secret);
    let mut sum: u128 = 0;
    let mut n: u32 = 0;
    let mut last: u32 = 0;
    for i in 0..K {
        if amounts[i] != 0 {
            let fill = note2(KIND_ASSET, asset, amounts[i], 0, owner, blindings[i], labels[i]);
            assert(root_from_path(fill, indexes[i], paths[i]) == period);
            if n != 0 {
                assert(indexes[i] > last); // fills in leaf order: none counted twice
            }
            last = indexes[i];
            sum += amounts[i];
            n += 1;
        }
    }
    assert(sum == total);
    assert(n == count);
    let _ = context;
}

global UETH: Field = 0xc9f9;

fn f(owner: Field, amount: u128, blinding: Field) -> Field {
    note2(KIND_ASSET, UETH, amount, 0, owner, blinding, 31)
}

/// Period set [someone else's fill, my 3 UETH fill, my 2 UETH fill]: root and the two paths.
fn period() -> (Field, [Field; DEPTH], [Field; DEPTH]) {
    let z = luminary::zeros();
    let other = f(123, 7, 9);
    let a = f(owner_pub(42), 3, 77);
    let b = f(owner_pub(42), 2, 78);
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
    (root, pa, pb)
}

fn state(secret: Field, a: [u128; 2], idx: [u32; 2], total: u128, count: u32) {
    let (root, pa, pb) = period();
    let mut amounts = [0; K];
    let mut blindings = [0; K];
    let mut labels = [0; K];
    let mut indexes = [0; K];
    let mut paths = [[0; DEPTH]; K];
    amounts[0] = a[0];
    amounts[1] = a[1];
    blindings[0] = 77;
    blindings[1] = 78;
    labels[0] = 31;
    labels[1] = 31;
    indexes[0] = idx[0];
    indexes[1] = idx[1];
    paths[0] = pa;
    paths[1] = pb;
    main(secret, amounts, blindings, labels, indexes, paths, root, UETH, total, count, 5);
}

#[test]
fn two_fills_add_up() {
    state(42, [3, 2], [1, 2], 5, 2);
}

#[test]
fn one_fill_is_a_smaller_statement() {
    state(42, [3, 0], [1, 0], 3, 1);
}

#[test(should_fail)]
fn the_total_must_be_the_sum() {
    state(42, [3, 2], [1, 2], 6, 2);
}

#[test(should_fail)]
fn the_count_must_be_the_fills() {
    state(42, [3, 2], [1, 2], 5, 3);
}

#[test(should_fail)]
fn someone_elses_fills_do_not_count() {
    state(43, [3, 2], [1, 2], 5, 2);
}

#[test(should_fail)]
fn an_amount_cannot_be_inflated() {
    state(42, [4, 2], [1, 2], 6, 2);
}

#[test(should_fail)]
fn a_fill_cannot_count_twice() {
    let (root, pa, _) = period();
    let mut amounts = [0; K];
    let mut blindings = [0; K];
    let mut labels = [0; K];
    let mut indexes = [0; K];
    let mut paths = [[0; DEPTH]; K];
    for i in 0..2 {
        amounts[i] = 3;
        blindings[i] = 77;
        labels[i] = 31;
        indexes[i] = 1;
        paths[i] = pa;
    }
    main(42, amounts, blindings, labels, indexes, paths, root, UETH, 6, 2, 5);
}

// TransactProof V2: V1's transact over typed notes. Spends up to two notes of one fungible kind (asset or margin) and one
// asset and creates two notes of the same kind and asset, releasing `released` to a public recipient and `fee` to a
// relayer. Withdrawals, merges, splits and private transfers, exactly as in V1; the kind is public, so the pool knows
// whether value leaves as tokens (asset) or as margin. Positions, tickets, Square Notes and outcome claims never move
// here: they carry per-note data and change only through their own circuits.
// Labels and the association set work as in V1: same private label in and out, an optional association proof, and the
// ragequit's public label.
use luminary::{DEPTH, asp_leaf, nullifier, owner_pub, root_from_path};
use luminary_v2::{KIND_ASSET, KIND_MARGIN, KIND_POSITION, fungible, note2};

fn main(
    secret: Field,
    label: Field,
    in_amounts: [u128; 2],
    in_blindings: [Field; 2],
    in_indexes: [u32; 2],
    in_paths: [[Field; DEPTH]; 2],
    out_owners: [Field; 2],
    out_amounts: [u128; 2],
    out_blindings: [Field; 2],
    asp_index: u32,
    asp_path: [Field; DEPTH],
    root: pub Field,
    asp_root: pub Field, // 0 = no association proof (the pool accepts that only where it does not require one)
    spent: pub [Field; 2],
    outputs: pub [Field; 2],
    kind: pub Field,
    asset: pub Field,
    released: pub u128,
    fee: pub u128,
    context: pub Field,
    public_label: pub Field, // 0 = the label stays private
) {
    assert(fungible(kind));
    let owner = owner_pub(secret);
    let mut total_in: u128 = 0;
    for i in 0..2 {
        let commitment = note2(kind, asset, in_amounts[i], 0, owner, in_blindings[i], label);
        if in_amounts[i] != 0 {
            assert(root_from_path(commitment, in_indexes[i], in_paths[i]) == root);
        }
        assert(spent[i] == nullifier(secret, commitment, in_indexes[i]));
        total_in += in_amounts[i];
    }
    assert(spent[0] != spent[1]); // the same note cannot be spent twice in one transaction

    let mut total_out: u128 = released + fee;
    for i in 0..2 {
        assert(outputs[i] == note2(kind, asset, out_amounts[i], 0, out_owners[i], out_blindings[i], label));
        total_out += out_amounts[i];
    }
    assert(total_in == total_out);

    if asp_root != 0 {
        assert(root_from_path(asp_leaf(label), asp_index, asp_path) == asp_root);
    }
    if public_label != 0 {
        assert(label == public_label);
    }
    let _ = context;
}

global L: Field = 555;

fn n(kind: Field, owner: Field, amount: u128, blinding: Field, label: Field) -> Field {
    note2(kind, 0, amount, 0, owner, blinding, label)
}

/// Tree [other note, 1000-unit note, 500-unit note] where the last two belong to secret 42 under label L.
fn tree_of(kind: Field, a: Field, b: Field) -> (Field, [Field; DEPTH], [Field; DEPTH]) {
    let z = luminary::zeros();
    let other = n(kind, 123, 5, 9, 1);
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [other, a, b], 3);
    let mut path_a = [0; DEPTH];
    let mut path_b = [0; DEPTH];
    for i in 1..DEPTH {
        path_a[i] = z[i];
        path_b[i] = z[i];
    }
    path_a[0] = other;
    path_a[1] = luminary::node(b, z[0]);
    path_b[0] = z[0];
    path_b[1] = luminary::node(other, a);
    (root, path_a, path_b)
}

fn tree(kind: Field) -> (Field, [Field; DEPTH], [Field; DEPTH], Field, Field) {
    let a = n(kind, owner_pub(42), 1000, 77, L);
    let b = n(kind, owner_pub(42), 500, 78, L);
    let (root, path_a, path_b) = tree_of(kind, a, b);
    (root, path_a, path_b, a, b)
}

/// Association set [asp_leaf(777), asp_leaf(label)]: its root and the second leaf's path.
fn asp_set(label: Field) -> (Field, [Field; DEPTH]) {
    let z = luminary::zeros();
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [asp_leaf(777), asp_leaf(label)], 2);
    let mut path = [0; DEPTH];
    for i in 1..DEPTH {
        path[i] = z[i];
    }
    path[0] = asp_leaf(777);
    (root, path)
}

/// bob (42) withdraws 400 + fee 10 from his 1000 note of `kind` with a dummy second input.
fn withdraw(kind: Field, asp_index: u32, asp_path: [Field; DEPTH], asp_root: Field, public_label: Field, fee: u128) {
    let (root, path_a, _, a, _) = tree(kind);
    let owner = owner_pub(42);
    let dummy = n(kind, owner, 0, 555, L);
    let change = 600 - fee;
    let outputs = [n(kind, owner, change, 1, L), n(kind, owner, 0, 2, L)];
    main(
        42, L, [1000, 0], [77, 555], [1, 0], [path_a, [0; DEPTH]], [owner, owner], [change, 0], [1, 2], asp_index, asp_path,
        root, asp_root, [nullifier(42, a, 1), nullifier(42, dummy, 0)], outputs, kind, 0, 400, fee, 99, public_label,
    );
}

#[test]
fn withdraws_an_asset_with_change_and_a_dummy_input() {
    withdraw(KIND_ASSET, 0, [0; DEPTH], 0, 0, 10);
}

#[test]
fn moves_margin_the_same_way() {
    withdraw(KIND_MARGIN, 0, [0; DEPTH], 0, 0, 10);
}

#[test]
fn proves_its_label_is_in_the_association_set() {
    let (asp_root, asp_path) = asp_set(L);
    withdraw(KIND_ASSET, 1, asp_path, asp_root, 0, 10);
}

#[test(should_fail)]
fn a_label_outside_the_association_set_fails() {
    let (asp_root, asp_path) = asp_set(999);
    withdraw(KIND_ASSET, 1, asp_path, asp_root, 0, 10);
}

#[test]
fn ragequit_shows_the_label() {
    withdraw(KIND_ASSET, 0, [0; DEPTH], 0, L, 0);
}

#[test(should_fail)]
fn ragequit_cannot_claim_another_label() {
    withdraw(KIND_ASSET, 0, [0; DEPTH], 0, 556, 0);
}

#[test(should_fail)]
fn a_position_never_moves_here() {
    withdraw(KIND_POSITION, 0, [0; DEPTH], 0, 0, 10);
}

#[test]
fn merges_two_notes_into_one() {
    let (root, path_a, path_b, a, b) = tree(KIND_ASSET);
    let owner = owner_pub(42);
    let outputs = [n(KIND_ASSET, owner, 1500, 1, L), n(KIND_ASSET, owner, 0, 2, L)];
    main(
        42, L, [1000, 500], [77, 78], [1, 2], [path_a, path_b], [owner, owner], [1500, 0], [1, 2], 0, [0; DEPTH], root, 0,
        [nullifier(42, a, 1), nullifier(42, b, 2)], outputs, KIND_ASSET, 0, 0, 0, 99, 0,
    );
}

#[test(should_fail)]
fn outputs_keep_the_kind() {
    // an asset note cannot come out as margin (or the reverse) without its own circuit
    let (root, path_a, path_b, a, b) = tree(KIND_ASSET);
    let owner = owner_pub(42);
    let outputs = [n(KIND_MARGIN, owner, 1500, 1, L), n(KIND_ASSET, owner, 0, 2, L)];
    main(
        42, L, [1000, 500], [77, 78], [1, 2], [path_a, path_b], [owner, owner], [1500, 0], [1, 2], 0, [0; DEPTH], root, 0,
        [nullifier(42, a, 1), nullifier(42, b, 2)], outputs, KIND_ASSET, 0, 0, 0, 99, 0,
    );
}

#[test(should_fail)]
fn notes_of_two_kinds_cannot_merge() {
    let owner = owner_pub(42);
    let a = n(KIND_ASSET, owner, 1000, 77, L);
    let b = n(KIND_MARGIN, owner, 500, 78, L);
    let (root, path_a, path_b) = tree_of(KIND_ASSET, a, b);
    let outputs = [n(KIND_ASSET, owner, 1500, 1, L), n(KIND_ASSET, owner, 0, 2, L)];
    main(
        42, L, [1000, 500], [77, 78], [1, 2], [path_a, path_b], [owner, owner], [1500, 0], [1, 2], 0, [0; DEPTH], root, 0,
        [nullifier(42, a, 1), nullifier(42, b, 2)], outputs, KIND_ASSET, 0, 0, 0, 99, 0,
    );
}

#[test(should_fail)]
fn a_v1_note_cannot_be_spent_as_v2() {
    let owner = owner_pub(42);
    let a = luminary::note(owner, 0, 1000, 77, L); // V1's commitment of the same value
    let b = n(KIND_ASSET, owner, 500, 78, L);
    let (root, path_a, _) = tree_of(KIND_ASSET, a, b);
    let dummy = n(KIND_ASSET, owner, 0, 555, L);
    let outputs = [n(KIND_ASSET, owner, 600, 1, L), n(KIND_ASSET, owner, 0, 2, L)];
    main(
        42, L, [1000, 0], [77, 555], [1, 0], [path_a, [0; DEPTH]], [owner, owner], [600, 0], [1, 2], 0, [0; DEPTH], root, 0,
        [nullifier(42, a, 1), nullifier(42, dummy, 0)], outputs, KIND_ASSET, 0, 400, 0, 99, 0,
    );
}

#[test(should_fail)]
fn notes_of_two_labels_cannot_merge() {
    let owner = owner_pub(42);
    let a = n(KIND_ASSET, owner, 1000, 77, L);
    let b = n(KIND_ASSET, owner, 500, 78, 556); // bob's note from another deposit
    let (root, path_a, path_b) = tree_of(KIND_ASSET, a, b);
    let outputs = [n(KIND_ASSET, owner, 1500, 1, L), n(KIND_ASSET, owner, 0, 2, L)];
    main(
        42, L, [1000, 500], [77, 78], [1, 2], [path_a, path_b], [owner, owner], [1500, 0], [1, 2], 0, [0; DEPTH], root, 0,
        [nullifier(42, a, 1), nullifier(42, b, 2)], outputs, KIND_ASSET, 0, 0, 0, 99, 0,
    );
}

#[test(should_fail)]
fn cannot_create_value() {
    let (root, path_a, path_b, a, b) = tree(KIND_ASSET);
    let owner = owner_pub(42);
    let outputs = [n(KIND_ASSET, owner, 1501, 1, L), n(KIND_ASSET, owner, 0, 2, L)];
    main(
        42, L, [1000, 500], [77, 78], [1, 2], [path_a, path_b], [owner, owner], [1501, 0], [1, 2], 0, [0; DEPTH], root, 0,
        [nullifier(42, a, 1), nullifier(42, b, 2)], outputs, KIND_ASSET, 0, 0, 0, 99, 0,
    );
}

#[test(should_fail)]
fn cannot_spend_one_note_twice() {
    let (root, path_a, _, a, _) = tree(KIND_ASSET);
    let owner = owner_pub(42);
    let outputs = [n(KIND_ASSET, owner, 2000, 1, L), n(KIND_ASSET, owner, 0, 2, L)];
    main(
        42, L, [1000, 1000], [77, 77], [1, 1], [path_a, path_a], [owner, owner], [2000, 0], [1, 2], 0, [0; DEPTH], root, 0,
        [nullifier(42, a, 1), nullifier(42, a, 1)], outputs, KIND_ASSET, 0, 0, 0, 99, 0,
    );
}

#[test(should_fail)]
fn another_key_cannot_spend() {
    let (root, path_a, _, a, _) = tree(KIND_ASSET);
    let owner = owner_pub(43);
    let dummy = n(KIND_ASSET, owner, 0, 555, L);
    let outputs = [n(KIND_ASSET, owner, 600, 1, L), n(KIND_ASSET, owner, 0, 2, L)];
    main(
        43, L, [1000, 0], [77, 555], [1, 0], [path_a, [0; DEPTH]], [owner, owner], [600, 0], [1, 2], 0, [0; DEPTH], root, 0,
        [nullifier(43, a, 1), nullifier(43, dummy, 0)], outputs, KIND_ASSET, 0, 400, 0, 99, 0,
    );
}

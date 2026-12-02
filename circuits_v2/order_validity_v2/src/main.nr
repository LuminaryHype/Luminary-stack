// OrderValidityProof V2: V1's order_validity over typed notes. Spends one asset note in a known root into a V2 order
// lock for the auction's asset and returns the rest as change. A buy spends a note of the auction's quote token, a sell
// a note of the asset; the side stays private (the change note hides which token it holds). A relayed order pays `fee`
// wei from a second, separate native (asset 0) note, so the fee never reveals the side; `context` binds chain, pool,
// auction, relayer and fee. With fee = 0 there is no fee note: fee_spent and fee_change are 0.
// Spot orders spend and lock asset notes (KIND_ASSET); margin orders come with the perp circuits (M5). Every V2 order
// is plain: V1's reserved terms are gone from the V2 order hash.
// Labels: the order and its change keep the order note's label; the fee change keeps the fee note's label. With
// `asp_root` != 0 the proof also shows both labels are in the published association set.
// Bounds keep every product in auction_clear_v2 inside u128. `min_lock` is the market minimum ([asset, quote]).
use luminary::{DEPTH, asp_leaf, nullifier, owner_pub, root_from_path};
use luminary_v2::{KIND_ASSET, note2, order2};

global MIN_QTY: u128 = 1000;
global MAX_QTY: u128 = 0x100000000000000; // 2^56 micro-units
global MAX_PRICE: u128 = 0x1000000000000; // 2^48 micro-USD
global MAX_LOCK: u128 = 0x10000000000000000; // 2^64 micro-units
global MAX_ROLLS: u32 = 11;

fn main(
    secret: Field,
    label: Field,
    blinding: Field,
    note_amount: u128,
    leaf_index: u32,
    path: [Field; DEPTH],
    change_blinding: Field,
    fee_label: Field,
    fee_note_amount: u128,
    fee_blinding: Field,
    fee_index: u32,
    fee_path: [Field; DEPTH],
    fee_change_blinding: Field,
    buy: bool,
    qty: u128,
    has_limit: bool,
    limit_usd: u128,
    roll: bool,
    rolls_left: u32,
    lock: u128,
    salt: Field,
    asp_index: u32,
    asp_path: [Field; DEPTH],
    fee_asp_index: u32,
    fee_asp_path: [Field; DEPTH],
    root: pub Field,
    spent: pub Field,
    fee_spent: pub Field,
    change: pub Field,
    fee_change: pub Field,
    asset: pub Field, // the auction's asset
    unit: pub u128, // its base units per micro-unit
    quote_token: pub Field, // the auction's quote token
    quote_unit: pub u128,
    commitment: pub Field,
    fee: pub u128, // wei to the relayer
    context: pub Field,
    asp_root: pub Field, // 0 = no association proof (the pool accepts that only where it does not require one)
    min_lock: pub [u128; 2],
) {
    let owner = owner_pub(secret);
    let note_asset = if buy { quote_token } else { asset };
    let input = note2(KIND_ASSET, note_asset, note_amount, 0, owner, blinding, label);
    assert(root_from_path(input, leaf_index, path) == root);
    assert(spent == nullifier(secret, input, leaf_index));

    let locked = lock * (if buy { quote_unit } else { unit });
    assert(locked <= note_amount);
    assert(change == note2(KIND_ASSET, note_asset, note_amount - locked, 0, owner, change_blinding, label));

    if fee == 0 {
        assert(fee_spent == 0);
        assert(fee_change == 0);
    } else {
        let fee_input = note2(KIND_ASSET, 0, fee_note_amount, 0, owner, fee_blinding, fee_label);
        assert(root_from_path(fee_input, fee_index, fee_path) == root);
        assert(fee_spent == nullifier(secret, fee_input, fee_index));
        assert(fee_spent != spent);
        assert(fee <= fee_note_amount);
        assert(fee_change == note2(KIND_ASSET, 0, fee_note_amount - fee, 0, owner, fee_change_blinding, fee_label));
    }

    assert((qty >= MIN_QTY) & (qty < MAX_QTY));
    assert((lock > 0) & (lock < MAX_LOCK));
    assert(lock >= (if buy { min_lock[1] } else { min_lock[0] }));
    if asp_root != 0 {
        assert(root_from_path(asp_leaf(label), asp_index, asp_path) == asp_root);
        if fee != 0 {
            assert(root_from_path(asp_leaf(fee_label), fee_asp_index, fee_asp_path) == asp_root);
        }
    }
    assert(limit_usd < MAX_PRICE);
    if !buy {
        assert(lock == qty);
    }
    assert(rolls_left <= (if roll { MAX_ROLLS } else { 0 }));
    if !has_limit {
        assert(limit_usd == 0);
    }
    assert(commitment == order2(KIND_ASSET, owner, asset, buy, qty, has_limit, limit_usd, roll, rolls_left, lock, salt, label));
    let _ = context;
}

global UETH: Field = 0xc9f9;
global TQ: Field = 0x7e;
global UNIT: u128 = 1000000000000;
global QUNIT: u128 = 1;
global L: Field = 31;
global FL: Field = 32;

fn n2(asset: Field, amount: u128, blinding: Field, label: Field) -> Field {
    note2(KIND_ASSET, asset, amount, 0, owner_pub(42), blinding, label)
}

/// Tree [order note (label L), native fee note (label FL)] for secret 42; returns root and both paths.
fn tree(asset: Field, amount: u128, fee_amount: u128) -> (Field, [Field; DEPTH], [Field; DEPTH], Field, Field) {
    let z = luminary::zeros();
    let mine = n2(asset, amount, 77, L);
    let fee_note = n2(0, fee_amount, 88, FL);
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [mine, fee_note], 2);
    let mut path = [0; DEPTH];
    let mut fee_path = [0; DEPTH];
    for i in 1..DEPTH {
        path[i] = z[i];
        fee_path[i] = z[i];
    }
    path[0] = fee_note;
    fee_path[0] = mine;
    (root, path, fee_path, mine, fee_note)
}

/// Places an order of label `order_label` from an asset note (label L), relayed from the fee note (FL) when fee > 0.
/// `asp` is (root, path of leaf 1, path of leaf 2) or zeros.
fn place_full(
    buy: bool,
    note_asset: Field,
    note_amount: u128,
    lock: u128,
    qty: u128,
    fee: u128,
    fee_note_amount: u128,
    order_label: Field,
    asp: (Field, [Field; DEPTH], [Field; DEPTH]),
    min_lock: [u128; 2],
) {
    let (root, path, fee_path, mine, fee_note) = tree(note_asset, note_amount, fee_note_amount);
    let owner = owner_pub(42);
    let unit = if buy { QUNIT } else { UNIT };
    let locked = lock * unit;
    let change = n2(note_asset, if note_amount >= locked { note_amount - locked } else { 0 }, 5, L); // failures come from main
    let (fee_spent, fee_change) = if fee == 0 {
        (0, 0)
    } else {
        (nullifier(42, fee_note, 1), n2(0, if fee_note_amount >= fee { fee_note_amount - fee } else { 0 }, 6, FL))
    };
    let commitment = order2(KIND_ASSET, owner, UETH, buy, qty, true, 250000000, true, 11, lock, 99, order_label);
    let (asp_root, asp_path, fee_asp_path) = asp;
    main(
        42, L, 77, note_amount, 0, path, 5, FL, fee_note_amount, 88, 1, fee_path, 6, buy, qty, true, 250000000, true, 11,
        lock, 99, 1, asp_path, 2, fee_asp_path, root, nullifier(42, mine, 0), fee_spent, change, fee_change, UETH, UNIT, TQ,
        QUNIT, commitment, fee, 123, asp_root, min_lock,
    );
}

global NO_ASP: (Field, [Field; DEPTH], [Field; DEPTH]) = (0, [0; DEPTH], [0; DEPTH]);

fn place(buy: bool, note_asset: Field, note_amount: u128, lock: u128, qty: u128, fee: u128, fee_note_amount: u128) {
    place_full(buy, note_asset, note_amount, lock, qty, fee, fee_note_amount, L, NO_ASP, [0, 0]);
}

#[test]
fn places_a_self_submitted_buy_from_a_quote_note() {
    place(true, TQ, 1000000000, 800000000, 3000000, 0, 0); // 3 UETH, $800 of TQ locked
}

#[test]
fn places_a_relayed_sell_paying_the_fee_from_a_native_note() {
    place(false, UETH, 5000000000000000000, 2000000, 2000000, 400000000000000, 1000000000000000);
}

#[test(should_fail)]
fn a_buy_cannot_lock_the_native_coin() {
    place(true, 0, 1000000000, 800000000, 3000000, 0, 0);
}

#[test(should_fail)]
fn a_sell_cannot_lock_the_quote() {
    place(false, TQ, 5000000000000000000, 2000000, 2000000, 0, 0);
}

#[test(should_fail)]
fn cannot_lock_more_than_the_note() {
    place(true, TQ, 799999999, 800000000, 3000000, 0, 0);
}

#[test(should_fail)]
fn cannot_pay_more_fee_than_the_fee_note() {
    place(false, UETH, 5000000000000000000, 2000000, 2000000, 1000000000000001, 1000000000000000);
}

#[test(should_fail)]
fn quantity_is_bounded() {
    place(false, UETH, 0xffffffffffffffffffffffffffffffff, MAX_QTY, MAX_QTY, 0, 0);
}

#[test(should_fail)]
fn a_sell_locks_exactly_its_quantity() {
    place(false, UETH, 5000000000000000000, 2000001, 2000000, 0, 0);
}

#[test(should_fail)]
fn the_order_keeps_the_notes_label() {
    place_full(true, TQ, 1000000000, 800000000, 3000000, 0, 0, 9999, NO_ASP, [0, 0]);
}

#[test(should_fail)]
fn a_v1_note_cannot_place_a_v2_order() {
    // the same value as a V1 commitment: the root holds no V2 note
    let z = luminary::zeros();
    let v1 = luminary::note(owner_pub(42), TQ, 1000000000, 77, L);
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [v1], 1);
    let mut path = [0; DEPTH];
    for i in 0..DEPTH {
        path[i] = z[i];
    }
    let owner = owner_pub(42);
    let commitment = order2(KIND_ASSET, owner, UETH, true, 3000000, true, 250000000, true, 11, 800000000, 99, L);
    main(
        42, L, 77, 1000000000, 0, path, 5, FL, 0, 0, 0, [0; DEPTH], 0, true, 3000000, true, 250000000, true, 11, 800000000,
        99, 0, [0; DEPTH], 0, [0; DEPTH], root, nullifier(42, v1, 0), 0, n2(TQ, 200000000, 5, L), 0, UETH, UNIT, TQ, QUNIT,
        commitment, 0, 123, 0, [0, 0],
    );
}

/// Association set [asp_leaf(777), asp_leaf(label), asp_leaf(fee_label)]: its root and the paths of leaves 1 and 2.
fn asp_set(label: Field, fee_label: Field) -> (Field, [Field; DEPTH], [Field; DEPTH]) {
    let z = luminary::zeros();
    let leaves = [asp_leaf(777), asp_leaf(label), asp_leaf(fee_label)];
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], leaves, 3);
    let mut path = [0; DEPTH];
    let mut fee_path = [0; DEPTH];
    for i in 2..DEPTH {
        path[i] = z[i];
        fee_path[i] = z[i];
    }
    path[0] = leaves[0];
    path[1] = luminary::node(leaves[2], z[0]);
    fee_path[0] = z[0];
    fee_path[1] = luminary::node(leaves[0], leaves[1]);
    (root, path, fee_path)
}

fn sell_screened(asp: (Field, [Field; DEPTH], [Field; DEPTH]), min_lock: [u128; 2]) {
    place_full(false, UETH, 5000000000000000000, 2000000, 2000000, 400000000000000, 1000000000000000, L, asp, min_lock);
}

#[test]
fn proves_both_labels_are_in_the_association_set() {
    sell_screened(asp_set(L, FL), [0, 0]);
}

#[test(should_fail)]
fn a_blocked_order_label_cannot_trade() {
    sell_screened(asp_set(999, FL), [0, 0]);
}

#[test(should_fail)]
fn a_blocked_fee_label_cannot_pay_a_relayer() {
    sell_screened(asp_set(L, 999), [0, 0]);
}

#[test]
fn a_sell_at_the_asset_minimum_places() {
    sell_screened(asp_set(L, FL), [2000000, 999999999]);
}

#[test(should_fail)]
fn a_sell_below_the_asset_minimum_fails() {
    sell_screened(asp_set(L, FL), [2000001, 0]);
}

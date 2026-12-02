// Luminary V2 typed notes. A V2 note says what kind of value it holds: an asset, margin, a perp position, a capped
// ticket, a Square Note or an outcome claim. Its commitment hashes the kind with everything else, under a domain tag of
// its own (TAG_NOTE_V2), so a V1 note can never be passed off as a V2 note, nor a note of one kind as another.
//   commitment = Poseidon2(TAG_NOTE_V2, kind, asset, amount, aux, owner, blinding, label)
// `asset` is the token (Asset, Margin, Outcome) or the MarketRegistry id (Position, Ticket, Square). `aux` binds the
// kind's own data (for a position: the hash of size, entry price, funding checkpoint and liquidation tag); fungible
// kinds keep it 0. `label` is the deposit the value descends from, exactly as in V1 (association sets, ragequit).
// Owner keys, nullifiers, the commitment tree and association leaves are V1's (the `luminary` library).
use poseidon::poseidon2::Poseidon2;

pub mod outcome;
pub mod square;
pub mod tickets;
pub mod tier;

global TAG_NOTE_V2: Field = 9;
global TAG_ORDER_V2: Field = 10;

pub global KIND_ASSET: Field = 0;
pub global KIND_MARGIN: Field = 1;
pub global KIND_POSITION: Field = 2;
pub global KIND_TICKET: Field = 3;
pub global KIND_SQUARE: Field = 4;
pub global KIND_OUTCOME: Field = 5;
global KINDS: u32 = 6;

pub fn valid_kind(kind: Field) -> bool {
    (kind as u32) < KINDS
}

/// Asset and margin notes are interchangeable value: they merge, split and move. The others carry per-note data in `aux`.
pub fn fungible(kind: Field) -> bool {
    (kind == KIND_ASSET) | (kind == KIND_MARGIN)
}

/// A resting V2 order, under a domain tag of its own (TAG_ORDER_V2): a V1 order can never be settled as a V2 order.
/// `kind` is what the order spends and its fills create (spot orders: KIND_ASSET). `lock` is what it holds: quote
/// micro-units for a buy, asset micro-units (= qty) for a sell. V1's reserved terms (min_qty, display, peg, rfq) are
/// gone: every V2 auction order is plain.
pub fn order2(
    kind: Field,
    owner: Field,
    asset: Field,
    buy: bool,
    qty: u128,
    has_limit: bool,
    limit_usd: u128,
    roll: bool,
    rolls_left: u32,
    lock: u128,
    salt: Field,
    label: Field,
) -> Field {
    Poseidon2::hash(
        [
            TAG_ORDER_V2, kind, owner, asset, buy as Field, qty as Field, has_limit as Field, limit_usd as Field,
            roll as Field, rolls_left as Field, lock as Field, salt, label,
        ],
        13,
    )
}

pub fn note2(kind: Field, asset: Field, amount: u128, aux: Field, owner: Field, blinding: Field, label: Field) -> Field {
    Poseidon2::hash([TAG_NOTE_V2, kind, asset, amount as Field, aux, owner, blinding, label], 8)
}

#[test]
fn kinds() {
    assert(valid_kind(KIND_OUTCOME));
    assert(!valid_kind(6));
    assert(fungible(KIND_ASSET) & fungible(KIND_MARGIN));
    assert(!fungible(KIND_POSITION) & !fungible(KIND_SQUARE));
}

#[test]
fn a_v2_note_is_not_a_v1_note_and_kinds_differ() {
    let v1 = luminary::note(7, 11, 1000, 13, 17);
    assert(note2(KIND_ASSET, 11, 1000, 0, 7, 13, 17) != v1);
    assert(note2(KIND_ASSET, 11, 1000, 0, 7, 13, 17) != note2(KIND_MARGIN, 11, 1000, 0, 7, 13, 17));
}

/// The same value as src/shielded/v2/notes.ts noteV2(1, 11, 1000, 0, 7, 13, 17) (src/shielded/v2/notes.check.ts).
#[test]
fn matches_the_typescript_hash() {
    assert(note2(KIND_MARGIN, 11, 1000, 0, 7, 13, 17) == NOTE2_FIXTURE);
}
#[test]
fn a_v2_order_is_not_a_v1_order() {
    let v1 = luminary::order(7, 11, true, 3, true, 5, false, 0, 9, 13, 17, luminary::PLAIN);
    assert(order2(KIND_ASSET, 7, 11, true, 3, true, 5, false, 0, 9, 13, 17) != v1);
    assert(order2(KIND_ASSET, 7, 11, true, 3, true, 5, false, 0, 9, 13, 17) != order2(KIND_MARGIN, 7, 11, true, 3, true, 5, false, 0, 9, 13, 17));
}

/// The same value as src/shielded/v2/notes.ts orderV2(0, 7, 11, true, 3, true, 5, false, 0, 9, 13, 17).
#[test]
fn order_matches_the_typescript_hash() {
    assert(order2(KIND_ASSET, 7, 11, true, 3, true, 5, false, 0, 9, 13, 17) == ORDER2_FIXTURE);
}
global ORDER2_FIXTURE: Field = 0x0c9c1f951163889aedc25f335a7ca2c2d7138556981f66f0a24b76d5fc3c018a;
global NOTE2_FIXTURE: Field = 0x1fc5d3cf8f0c8ea466f9e5cb7b755dac188f65196823d574ffe30ec1800f9b80;

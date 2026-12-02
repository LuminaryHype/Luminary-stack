// SquareClearProof: one 64-slot shard of a Square call. Every order settles at the note value SquareVault pinned
// (`value`, micro-USD per note, after any haircut), less the call's fee:
//   mint        if value ≤ its limit: units = (amount − fee) · 1e6 / value as a Square note; else its quote comes back
//   redemption  if value ≥ its limit: (amount · value / 1e6) − fee as a margin note; else its notes come back
// (fees round up, units and payouts down: towards the pool). Shards chain a running state of the call's totals; the
// last shard publishes them: notes minted and redeemed (for SquareVault) and quote in and out (for the pool's cash).
use luminary::blind;
use luminary_v2::{KIND_MARGIN, note2};
use luminary_v2::square::{locked_note, square_note, square_order};
use poseidon::poseidon2::Poseidon2;

global N: u32 = 64;
global SHARDS: u32 = 4;
global TAG_STATE: Field = 17;
global BPS: u128 = 10000;
global MICRO: u128 = 1000000;

pub struct SOrder {
    owner: Field,
    salt: Field,
    label: Field,
    mint: bool,
    amount: u128,
    limit: u128,
}

pub struct State {
    shard: u32,
    sums: [u128; 4], // minted units, redeemed units, quote in (mints), quote out (redemptions)
}

pub fn hash_state(s: State) -> Field {
    Poseidon2::hash([TAG_STATE, s.shard as Field, s.sums[0] as Field, s.sums[1] as Field, s.sums[2] as Field, s.sums[3] as Field], 6)
}

fn ceil_div(a: u128, b: u128) -> u128 {
    (a + b - 1) / b
}

fn main(
    orders: [SOrder; N],
    prev: State,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    value: pub u128,
    fee_bps: pub u128,
    commitments: pub [Field; N],
    fills: pub [Field; N],
    refunds: pub [Field; N],
    state_in: pub Field,
    state_out: pub Field,
    last: pub bool,
    totals: pub [u128; 4], // last shard: minted, redeemed, quote in, quote out; zeros before
) {
    assert((value > 0) & (fee_bps < BPS));
    if state_in == 0 {
        assert((prev.shard == 0) & (prev.sums[0] == 0) & (prev.sums[1] == 0) & (prev.sums[2] == 0) & (prev.sums[3] == 0));
    } else {
        assert(hash_state(prev) == state_in);
    }
    assert(prev.shard < SHARDS);
    let mut next = prev;
    for i in 0..N {
        let o = orders[i];
        if commitments[i] == 0 {
            assert((fills[i] == 0) & (refunds[i] == 0));
        } else {
            assert(commitments[i] == square_order(o.owner, market, o.mint, o.amount, o.limit, o.salt, o.label));
            let ok = if o.mint { value <= o.limit } else { value >= o.limit };
            if !ok {
                assert(fills[i] == 0);
                assert(refunds[i] == locked_note(o.mint, market, quote_token, quote_unit, o.amount, o.owner, blind(o.salt, 1), o.label));
            } else {
                assert(refunds[i] == 0);
                if o.mint {
                    let fee = ceil_div(o.amount * fee_bps, BPS);
                    let units = (o.amount - fee) * MICRO / value;
                    assert(fills[i] == square_note(market, units, o.owner, blind(o.salt, 0), o.label));
                    next.sums[0] += units;
                    next.sums[2] += o.amount;
                } else {
                    let gross = o.amount * value / MICRO;
                    let payout = gross - ceil_div(gross * fee_bps, BPS);
                    assert(fills[i] == note2(KIND_MARGIN, quote_token, payout * quote_unit, 0, o.owner, blind(o.salt, 0), o.label));
                    next.sums[1] += o.amount;
                    next.sums[3] += payout;
                }
            }
        }
    }
    next.shard = prev.shard + 1;
    assert(hash_state(next) == state_out);
    for j in 0..4 {
        assert(totals[j] == if last { next.sums[j] } else { 0 });
    }
}

// --- tests: one note is worth $60,000; fee 10 bps.
global USDC: Field = 0x7e8;
global MKT: Field = 6;
global V: u128 = 60000000000;
global EMPTY: SOrder = SOrder { owner: 0, salt: 0, label: 0, mint: false, amount: 0, limit: 0 };

struct Case {
    orders: [SOrder; N],
    commitments: [Field; N],
    fills: [Field; N],
    refunds: [Field; N],
}

/// A $30,000 mint (limit $61,000), a 0.2-note redemption (limit $59,000), a mint whose limit ($59,000) the value misses.
fn case() -> Case {
    let mut c = Case { orders: [EMPTY; N], commitments: [0; N], fills: [0; N], refunds: [0; N] };
    c.orders[0] = SOrder { owner: 11, salt: 1011, label: 2011, mint: true, amount: 30000000000, limit: 61000000000 };
    c.orders[1] = SOrder { owner: 12, salt: 1012, label: 2012, mint: false, amount: 200000, limit: 59000000000 };
    c.orders[2] = SOrder { owner: 13, salt: 1013, label: 2013, mint: true, amount: 5000000000, limit: 59000000000 };
    for i in 0..3 {
        let o = c.orders[i];
        c.commitments[i] = square_order(o.owner, MKT, o.mint, o.amount, o.limit, o.salt, o.label);
    }
    // $30,000 less $30 of fee buys 0.4995 notes
    c.fills[0] = square_note(MKT, 499500, 11, blind(1011, 0), 2011);
    // 0.2 notes are $12,000, less $12
    c.fills[1] = note2(KIND_MARGIN, USDC, 11988000000, 0, 12, blind(1012, 0), 2012);
    c.refunds[2] = note2(KIND_MARGIN, USDC, 5000000000, 0, 13, blind(1013, 1), 2013);
    c
}

global TOTALS: [u128; 4] = [499500, 200000, 30000000000, 11988000000];

fn run(c: Case, totals: [u128; 4]) {
    let prev = State { shard: 0, sums: [0; 4] };
    let next = State { shard: 1, sums: totals };
    main(c.orders, prev, MKT, USDC, 1, V, 10, c.commitments, c.fills, c.refunds, 0, hash_state(next), true, totals);
}

#[test]
fn mints_and_redemptions_settle_at_the_pinned_value() {
    run(case(), TOTALS);
}

#[test(should_fail)]
fn a_mint_cannot_buy_more_notes() {
    let mut c = case();
    c.fills[0] = square_note(MKT, 499501, 11, blind(1011, 0), 2011);
    run(c, [499501, 200000, 30000000000, 11988000000]);
}

#[test(should_fail)]
fn a_missed_limit_is_refunded_not_filled() {
    let mut c = case();
    c.refunds[2] = 0;
    c.fills[2] = square_note(MKT, 83250, 13, blind(1013, 0), 2013);
    run(c, [582750, 200000, 35000000000, 11988000000]);
}

#[test(should_fail)]
fn the_totals_are_the_calls() {
    run(case(), [499500, 200000, 30000000000, 11988000000 + 1]);
}

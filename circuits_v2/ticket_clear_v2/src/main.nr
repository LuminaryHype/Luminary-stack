// TicketClearProof: one 64-slot shard of a leveraged call: Capped Tickets (`mm_bps` = 0) or margin perps (`mm_bps` =
// the market's maintenance margin). A call trades at the pinned HyperCore reference:
//   eligible   an open order whose limit the reference meets (a long's limit at or above it, a short's at or below),
//              within the market's leverage at the reference, and whose liquidation level sits at least two grid steps
//              from the reference (so its bucket lies beyond the fill price); every close order whose bucket is still
//              alive (`dead` = false)
//   sides      buys are open longs and closes of shorts, sells are open shorts and closes of longs. B and S are the
//              call's eligible totals; min(B, S) crosses inside the pool at the reference and the net (B − S) went to
//              HyperCore through CoreDesk, which filled `filled_abs` of it at `avg_px` (0 when it failed)
//   price      everyone settles at one blended price p = (min(B,S) · ref + filled_abs · avg_px) / (min(B,S) + filled_abs),
//              floored (ref when nothing filled)
//   fills      the lighter side fills in full; the heavier side fills min(B, S) + filled_abs, pro rata with largest-
//              remainder rounding, ties to the earliest slot of the call
//   outputs    an open order's fill becomes a position note at p (its margin scaled to the fill, funding indexes as
//              now, bucket from p) and its unused margin comes back; a close pays the closed part's value at p as a
//              margin note and keeps the rest of the position; a dead close (its bucket was liquidated after the order
//              rested) gets its position back unchanged, for the owner to claim its remainder (ticket_claim)
// Shards chain like auction_clear_v2: B, S and the rounding cuts are claims fixed in the first shard's state; the last
// shard checks every claim and that B − S is the net CoreDesk was asked for. New tickets publish their bucket (side and
// grid index, packed in `new_tags`) with the generation the pool must confirm is current.
// Cash: the last shard also publishes what the call pays out (`payouts`, the closes' margin notes) and the margin it
// frees (`released`: the closed part of each position's margin), both in quote micro-units.
// Opens only move margin from notes into tickets. So the pool needs payouts − released more tokens when tickets won,
// and holds released − payouts more than its notes when they lost: the settlement moves exactly that difference.
use luminary::blind;
use luminary_v2::{KIND_MARGIN, KIND_TICKET, note2, order2};
use luminary_v2::tickets::{close_order, liq_bucket, liq_level, ticket_note, ticket_value, within_leverage};
use poseidon::poseidon2::Poseidon2;

global N: u32 = 64;
global SHARDS: u32 = 4;
global TAG_STATE: Field = 15;
global MAX_PRICE: u128 = 0x1000000000000; // 2^48 micro-USD
global TWO_128: Field = 0x100000000000000000000000000000000;

pub struct TOrder {
    owner: Field,
    salt: Field,
    label: Field,
    close: bool,
    long: bool,
    qty: u128,
    limit_usd: u128, // open
    margin: u128, // quote micro-units
    entry_px: u128, // close
    paid0: [u128; 2], // close
    bucket: u128, // close
    gen: u32, // close
}

pub struct State {
    shard: u32,
    claims: [u128; 2], // B, S: the call's eligible buy and sell totals
    cut_rem: [u128; 2],
    cut_idx: [u32; 2],
    sums: [u128; 6], // added so far: eligible buy, eligible sell, filled buy, filled sell, payouts, released
}

pub fn hash_state(s: State) -> Field {
    Poseidon2::hash(
        [
            TAG_STATE, s.shard as Field, s.claims[0] as Field, s.claims[1] as Field, s.cut_rem[0] as Field,
            s.cut_rem[1] as Field, s.cut_idx[0] as Field, s.cut_idx[1] as Field, s.sums[0] as Field, s.sums[1] as Field,
            s.sums[2] as Field, s.sums[3] as Field, s.sums[4] as Field, s.sums[5] as Field,
        ],
        14,
    )
}

/// A new ticket's public bucket: 1 + bucket + long · 2^128 (0 = no new ticket in the slot).
pub fn tag(long: bool, bucket: u128) -> Field {
    1 + bucket as Field + (long as Field) * TWO_128
}

fn min(a: u128, b: u128) -> u128 {
    if a < b { a } else { b }
}

fn nonzero(x: u128) -> u128 {
    if x == 0 { 1 } else { x }
}

fn ranks_above(rem_a: u128, a: u32, rem_b: u128, b: u32) -> bool {
    (rem_a > rem_b) | ((rem_a == rem_b) & (a < b))
}

/// auction_clear_v2's allocate: this shard's part of splitting targets [buy, sell] over the call's totals.
fn allocate(
    qty: [u128; N],
    buy: [bool; N],
    totals: [u128; 2],
    targets: [u128; 2],
    bonus: [bool; N],
    cut_rem: [u128; 2],
    cut_idx: [u32; 2],
    base: u32,
) -> ([u128; N], [u128; 2]) {
    let mut filled: [u128; N] = [0; N];
    let mut sums: [u128; 2] = [0, 0];
    for i in 0..N {
        let side = if buy[i] { 0 } else { 1 };
        let (total, target) = (totals[side], targets[side]);
        let pro_rata = target < total;
        let scaled = qty[i] * target;
        let floor = if pro_rata { scaled / nonzero(total) } else { qty[i] };
        let rem = if pro_rata { scaled % nonzero(total) } else { 0 };
        filled[i] = floor + (if bonus[i] { 1 } else { 0 });
        sums[side] += filled[i];
        let slot = base + i;
        if bonus[i] {
            assert(rem > 0);
            assert(ranks_above(rem, slot, cut_rem[side], cut_idx[side]) | ((rem == cut_rem[side]) & (slot == cut_idx[side])));
        } else {
            assert(ranks_above(cut_rem[side], cut_idx[side], rem, slot));
        }
    }
    (filled, sums)
}

/// The blended price and the targets [buy, sell], from the claimed totals and CoreDesk's fill.
fn price_and_targets(claims: [u128; 2], ref_px: u128, filled_abs: u128, avg_px: u128) -> (u128, [u128; 2]) {
    let (b, s) = (claims[0], claims[1]);
    let crossed = min(b, s);
    let denom = crossed + filled_abs;
    let p = if denom == 0 { ref_px } else { (crossed * ref_px + filled_abs * avg_px) / denom };
    let targets = if b > s { [crossed + filled_abs, s] } else if s > b { [b, crossed + filled_abs] } else { [b, s] };
    (p, targets)
}

fn main(
    orders: [TOrder; N],
    bonus: [bool; N],
    prev: State,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    ref_px: pub u128, // pinned reference, micro-USD
    step: pub u128, // the market's grid (TicketBook)
    max_lev_x10: pub u128,
    mm_bps: pub u128, // maintenance margin: 0 for Capped Tickets
    paid: pub [u128; 2], // funding indexes now
    net_buy: pub bool, // the net CoreDesk was asked for: buy (true) or sell
    net_abs: pub u128,
    filled_abs: pub u128, // what CoreDesk confirmed (0 = failed or no net)
    avg_px: pub u128,
    commitments: pub [Field; N],
    fills: pub [Field; N],
    residuals: pub [Field; N],
    new_tags: pub [Field; N],
    new_gens: pub [u32; N],
    dead: pub [bool; N], // close orders whose bucket was liquidated
    state_in: pub Field,
    state_out: pub Field,
    last: pub bool,
    payouts: pub u128, // last shard: the call's total; 0 before
    released: pub u128, // last shard: the call's total; 0 before
) {
    assert((ref_px > 0) & (ref_px < MAX_PRICE) & (avg_px < MAX_PRICE) & (step > 0) & (mm_bps < 5000));
    if state_in == 0 {
        for j in 0..6 {
            assert(prev.sums[j] == 0);
        }
        assert(prev.shard == 0);
    } else {
        assert(hash_state(prev) == state_in);
    }
    assert(prev.shard < SHARDS);
    let base = prev.shard * N;
    let (p, targets) = price_and_targets(prev.claims, ref_px, filled_abs, avg_px);
    let mut next = prev;

    // 0. each slot is empty or its committed order; eligibility and side
    let mut buy: [bool; N] = [false; N];
    let mut size: [u128; N] = [0; N];
    for i in 0..N {
        let o = orders[i];
        let active = commitments[i] != 0;
        assert(!dead[i] | (active & o.close));
        if active {
            if o.close {
                assert(
                    commitments[i]
                        == close_order(o.owner, market, o.long, o.qty, o.entry_px, o.margin, o.paid0, o.bucket, o.gen, o.salt, o.label),
                );
            } else {
                assert(commitments[i] == order2(KIND_TICKET, o.owner, market, o.long, o.qty, true, o.limit_usd, false, 0, o.margin, o.salt, o.label));
            }
            buy[i] = if o.close { !o.long } else { o.long };
            let eligible = if o.close {
                !dead[i]
            } else {
                let meets = if o.long { o.limit_usd >= ref_px } else { o.limit_usd <= ref_px };
                let level = liq_level(o.long, o.qty, ref_px, o.margin, mm_bps);
                let room = if o.long { level + 2 * step <= ref_px } else { level >= ref_px + 2 * step };
                meets & within_leverage(o.qty, ref_px, o.margin, max_lev_x10) & room
            };
            if eligible {
                size[i] = o.qty;
                next.sums[if buy[i] { 0 } else { 1 }] += o.qty;
            }
        }
    }

    // 1. fills against the call's totals
    let (filled, s) = allocate(size, buy, prev.claims, targets, bonus, prev.cut_rem, prev.cut_idx, base);
    next.sums[2] += s[0];
    next.sums[3] += s[1];

    // 2. outputs
    for i in 0..N {
        let o = orders[i];
        let q = filled[i];
        let m_q = if commitments[i] != 0 { o.margin * q / o.qty } else { 0 };
        if commitments[i] == 0 {
            assert((fills[i] == 0) & (residuals[i] == 0) & (new_tags[i] == 0) & (new_gens[i] == 0));
        } else if o.close {
            assert((new_tags[i] == 0) & (new_gens[i] == 0));
            if dead[i] {
                // liquidated while resting: nothing trades, the position comes back for its remainder claim
                assert(fills[i] == 0);
                assert(
                    residuals[i]
                        == ticket_note(market, o.long, o.qty, o.entry_px, o.margin, o.paid0, o.bucket, o.gen, o.owner, blind(o.salt, 1), o.label),
                );
            } else {
                let payout = ticket_value(o.long, q, o.entry_px, m_q, o.paid0, p, paid);
                next.sums[4] += payout;
                next.sums[5] += m_q;
                assert(fills[i] == note2(KIND_MARGIN, quote_token, payout * quote_unit, 0, o.owner, blind(o.salt, 0), o.label));
                let rest = if q < o.qty {
                    ticket_note(market, o.long, o.qty - q, o.entry_px, o.margin - m_q, o.paid0, o.bucket, o.gen, o.owner, blind(o.salt, 1), o.label)
                } else {
                    0
                };
                assert(residuals[i] == rest);
            }
        } else {
            if q > 0 {
                let b = liq_bucket(o.long, q, p, m_q, step, mm_bps);
                assert(new_tags[i] == tag(o.long, b));
                assert(fills[i] == ticket_note(market, o.long, q, p, m_q, paid, b, new_gens[i], o.owner, blind(o.salt, 0), o.label));
            } else {
                assert((fills[i] == 0) & (new_tags[i] == 0) & (new_gens[i] == 0));
            }
            assert(residuals[i] == note2(KIND_MARGIN, quote_token, (o.margin - m_q) * quote_unit, 0, o.owner, blind(o.salt, 1), o.label));
        }
    }
    next.shard = prev.shard + 1;
    assert(hash_state(next) == state_out);

    if last {
        // the claimed totals are the call's, both sides filled their targets, and B − S is the net CoreDesk was asked for
        assert((next.sums[0] == next.claims[0]) & (next.sums[1] == next.claims[1]));
        assert((next.sums[2] == targets[0]) & (next.sums[3] == targets[1]));
        let (b, sell) = (next.claims[0], next.claims[1]);
        if b > sell {
            assert(net_buy & (net_abs == b - sell));
        } else {
            assert(!net_buy & (net_abs == sell - b));
        }
        assert(filled_abs <= net_abs);
        assert((payouts == next.sums[4]) & (released == next.sums[5]));
    } else {
        assert((payouts == 0) & (released == 0));
    }
}

// --- tests: BTC ticket market 3, ref $60,000, grid $300, 10x, funding indexes (7, 9). One shard (last).
// Open long 1 BTC (limit $61,000, $6,000 margin), open short 0.4 BTC (limit $59,000, $3,000), close of a long ticket
// 0.2 BTC from $58,000 ($1,000 margin), and an open long whose limit ($59,000) the reference does not meet.
// B = 1.0, S = 0.6: net buy 0.4; CoreDesk filled 0.3 at $60,010. p = (0.6 · 60,000 + 0.3 · 60,010) / 0.9.

global USDC: Field = 0x7e8;
global MKT: Field = 3;
global REF: u128 = 60000000000;
global STEP: u128 = 300000000;
global PAID: [u128; 2] = [7, 9];
global MAX: u128 = 0xffffffffffffffffffffffffffffffff;
global EMPTY: TOrder = TOrder {
    owner: 0, salt: 0, label: 0, close: false, long: false, qty: 0, limit_usd: 0, margin: 0, entry_px: 0, paid0: [0, 0],
    bucket: 0, gen: 0,
};

fn open_order(owner: Field, long: bool, qty: u128, limit: u128, margin: u128) -> TOrder {
    TOrder {
        owner, salt: owner + 1000, label: owner + 2000, close: false, long, qty, limit_usd: limit, margin, entry_px: 0,
        paid0: [0, 0], bucket: 0, gen: 0,
    }
}

fn commit(o: TOrder) -> Field {
    if o.close {
        close_order(o.owner, MKT, o.long, o.qty, o.entry_px, o.margin, o.paid0, o.bucket, o.gen, o.salt, o.label)
    } else {
        order2(KIND_TICKET, o.owner, MKT, o.long, o.qty, true, o.limit_usd, false, 0, o.margin, o.salt, o.label)
    }
}

struct Case {
    orders: [TOrder; N],
    commitments: [Field; N],
    fills: [Field; N],
    residuals: [Field; N],
    new_tags: [Field; N],
    dead: [bool; N],
    p: u128,
}

fn case() -> Case {
    let mut c = Case { orders: [EMPTY; N], commitments: [0; N], fills: [0; N], residuals: [0; N], new_tags: [0; N], dead: [false; N], p: 0 };
    c.orders[0] = open_order(11, true, 1000000, 61000000000, 6000000000);
    c.orders[1] = open_order(12, false, 400000, 59000000000, 3000000000);
    let closing = liq_bucket(true, 200000, 58000000000, 1000000000, STEP, 0);
    c.orders[2] = TOrder {
        owner: 13, salt: 1013, label: 2013, close: true, long: true, qty: 200000, limit_usd: 0, margin: 1000000000,
        entry_px: 58000000000, paid0: [1, 2], bucket: closing, gen: 0,
    };
    c.orders[3] = open_order(14, true, 500000, 59000000000, 3000000000); // the reference is above its limit
    for i in 0..4 {
        c.commitments[i] = commit(c.orders[i]);
    }
    let p = (600000 * REF + 300000 * 60010000000) / 900000;
    c.p = p;
    // the long fills 0.9 of 1.0 (the heavy side), with 0.9 of its margin
    let b0 = liq_bucket(true, 900000, p, 5400000000, STEP, 0);
    c.new_tags[0] = tag(true, b0);
    c.fills[0] = ticket_note(MKT, true, 900000, p, 5400000000, PAID, b0, 0, 11, blind(1011, 0), 2011);
    c.residuals[0] = note2(KIND_MARGIN, USDC, 600000000, 0, 11, blind(1011, 1), 2011);
    // the short fills in full
    let b1 = liq_bucket(false, 400000, p, 3000000000, STEP, 0);
    c.new_tags[1] = tag(false, b1);
    c.fills[1] = ticket_note(MKT, false, 400000, p, 3000000000, PAID, b1, 0, 12, blind(1012, 0), 2012);
    c.residuals[1] = note2(KIND_MARGIN, USDC, 0, 0, 12, blind(1012, 1), 2012);
    // the close pays its value at p; nothing of the ticket is left
    let v = ticket_value(true, 200000, 58000000000, 1000000000, [1, 2], p, PAID);
    c.fills[2] = note2(KIND_MARGIN, USDC, v, 0, 13, blind(1013, 0), 2013);
    // the ineligible long: its margin comes back
    c.residuals[3] = note2(KIND_MARGIN, USDC, 3000000000, 0, 14, blind(1014, 1), 2014);
    c
}

fn claims(b: u128, s: u128) -> State {
    State { shard: 0, claims: [b, s], cut_rem: [MAX, MAX], cut_idx: [0, 0], sums: [0; 6] }
}

/// One shard (the last) with the claims `prev`, the sums the shard adds `sums`, and CoreDesk's net and fill.
fn run(c: Case, prev: State, sums: [u128; 6], net_buy: bool, net_abs: u128, filled_abs: u128) {
    let next = State { shard: 1, claims: prev.claims, cut_rem: prev.cut_rem, cut_idx: prev.cut_idx, sums };
    main(
        c.orders, [false; N], prev, MKT, USDC, 1, REF, STEP, 100, 0, PAID, net_buy, net_abs, filled_abs, 60010000000,
        c.commitments, c.fills, c.residuals, c.new_tags, [0; N], c.dead, 0, hash_state(next), true, sums[4], sums[5],
    );
}

/// The main case's sums: the close pays its value and frees its whole $1,000 margin.
fn sums() -> [u128; 6] {
    let p = (600000 * REF + 300000 * 60010000000) / 900000;
    [1000000, 600000, 900000, 600000, ticket_value(true, 200000, 58000000000, 1000000000, [1, 2], p, PAID), 1000000000]
}

#[test]
fn a_ticket_call_settles_at_the_blended_price() {
    run(case(), claims(1000000, 600000), sums(), true, 400000, 300000);
}

#[test(should_fail)]
fn the_net_must_be_what_coredesk_was_asked_for() {
    run(case(), claims(1000000, 600000), sums(), true, 300000, 300000);
}

#[test(should_fail)]
fn the_net_has_the_side_coredesk_was_asked_for() {
    run(case(), claims(1000000, 600000), sums(), false, 400000, 300000);
}

#[test(should_fail)]
fn a_new_ticket_publishes_its_true_bucket() {
    let mut c = case();
    c.new_tags[1] = tag(false, 1);
    run(c, claims(1000000, 600000), sums(), true, 400000, 300000);
}

#[test(should_fail)]
fn only_a_close_can_be_dead() {
    let mut c = case();
    c.dead[1] = true;
    run(c, claims(1000000, 600000), sums(), true, 400000, 300000);
}

/// A lone close order of a long ticket: alive it pays its value at the reference, dead it pays nothing.
fn lone_close(dead: bool, pays: bool) {
    let mut c = Case { orders: [EMPTY; N], commitments: [0; N], fills: [0; N], residuals: [0; N], new_tags: [0; N], dead: [false; N], p: REF };
    c.orders[0] = TOrder {
        owner: 13, salt: 1013, label: 2013, close: true, long: true, qty: 200000, limit_usd: 0, margin: 1000000000,
        entry_px: 58000000000, paid0: [1, 2], bucket: 177, gen: 0,
    };
    c.commitments[0] = commit(c.orders[0]);
    c.dead[0] = dead;
    if pays {
        // alive: a 0.2 sell with nothing to cross and no CoreDesk fill (the intent failed): it closes nothing, so it
        // pays a note of the closed part's value (zero) and keeps the whole ticket
        let v = ticket_value(true, 0, 58000000000, 0, [1, 2], REF, PAID);
        assert(v == 0);
        c.fills[0] = note2(KIND_MARGIN, USDC, if dead { 1000000000 } else { v }, 0, 13, blind(1013, 0), 2013);
    }
    // alive but unfilled, or dead: either way the whole ticket comes back and nothing is freed
    c.residuals[0] = ticket_note(MKT, true, 200000, 58000000000, 1000000000, [1, 2], 177, 0, 13, blind(1013, 1), 2013);
    let (s, net) = if dead { (0, 0) } else { (200000, 200000) };
    run(c, claims(0, s), [0, s, 0, 0, 0, 0], false, net, 0);
}

#[test]
fn a_close_that_found_no_counterparty_keeps_its_ticket() {
    lone_close(false, true);
}

#[test]
fn a_dead_close_gets_its_position_back() {
    lone_close(true, false);
}

#[test(should_fail)]
fn a_dead_close_cannot_pay() {
    lone_close(true, true);
}

#[test(should_fail)]
fn a_dead_close_cannot_be_kept() {
    // a dead close whose position is not handed back
    let mut c = Case { orders: [EMPTY; N], commitments: [0; N], fills: [0; N], residuals: [0; N], new_tags: [0; N], dead: [false; N], p: REF };
    c.orders[0] = TOrder {
        owner: 13, salt: 1013, label: 2013, close: true, long: true, qty: 200000, limit_usd: 0, margin: 1000000000,
        entry_px: 58000000000, paid0: [1, 2], bucket: 177, gen: 0,
    };
    c.commitments[0] = commit(c.orders[0]);
    c.dead[0] = true;
    run(c, claims(0, 0), [0; 6], false, 0, 0);
}

#[test]
fn perps_get_buckets_at_their_maintenance_level() {
    // the main case as a perp market with 1% maintenance: the same fills, buckets nearer the entry
    let mut c = case();
    let p = c.p;
    let b0 = liq_bucket(true, 900000, p, 5400000000, STEP, 100);
    let b1 = liq_bucket(false, 400000, p, 3000000000, STEP, 100);
    assert((b0 != liq_bucket(true, 900000, p, 5400000000, STEP, 0)) | (b1 != liq_bucket(false, 400000, p, 3000000000, STEP, 0)));
    c.new_tags[0] = tag(true, b0);
    c.fills[0] = ticket_note(MKT, true, 900000, p, 5400000000, PAID, b0, 0, 11, blind(1011, 0), 2011);
    c.new_tags[1] = tag(false, b1);
    c.fills[1] = ticket_note(MKT, false, 400000, p, 3000000000, PAID, b1, 0, 12, blind(1012, 0), 2012);
    let prev = claims(1000000, 600000);
    let s = sums();
    let next = State { shard: 1, claims: prev.claims, cut_rem: prev.cut_rem, cut_idx: prev.cut_idx, sums: s };
    main(
        c.orders, [false; N], prev, MKT, USDC, 1, REF, STEP, 100, 100, PAID, true, 400000, 300000, 60010000000, c.commitments,
        c.fills, c.residuals, c.new_tags, [0; N], c.dead, 0, hash_state(next), true, s[4], s[5],
    );
}

#[test(should_fail)]
fn the_call_publishes_its_true_cash() {
    let mut s = sums();
    s[4] += 1; // a payout total one micro-unit high
    let c = case();
    let prev = claims(1000000, 600000);
    let next = State { shard: 1, claims: prev.claims, cut_rem: prev.cut_rem, cut_idx: prev.cut_idx, sums: sums() };
    main(
        c.orders, [false; N], prev, MKT, USDC, 1, REF, STEP, 100, 0, PAID, true, 400000, 300000, 60010000000, c.commitments,
        c.fills, c.residuals, c.new_tags, [0; N], c.dead, 0, hash_state(next), true, s[4], s[5],
    );
}

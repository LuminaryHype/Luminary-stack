// Capped Tickets: a leveraged long or short on a HyperCore perp whose loss stops at the margin put in (a zero floor).
// A Ticket note is note2(KIND_TICKET, market, margin, aux, owner, blinding, label): `amount` is the margin (quote
// micro-units, taken at $1), `aux` binds the rest:
//   aux = Poseidon2(TAG_TICKET_AUX, long, qty, entry_px, paid_long_0, paid_short_0, bucket, gen)
// Funding is two indexes that only grow, in micro-USD per asset token: what longs have paid and what shorts have paid
// since the market opened. A long owes qty · Δpaid_long and receives qty · Δpaid_short; a short the reverse. No signs.
// Liquidation: a position is liquidated once the price crosses the level where what is left of its margin falls to the
// market's maintenance share of its notional (`mm_bps`; 0 for Capped Tickets, whose level is where they are worth
// nothing). That level, rounded to one grid step towards the entry (never past it), is its bucket. A bucket is public as
// (market, long, bucket), and every ticket opened in its generation `gen` dies when the bucket is liquidated (the pool
// bumps its generation). Observers see how many tickets share a bucket, never their size or owner.
// All arithmetic rounds towards the pool: gains down, losses up.
// Orders: an open order is order2(KIND_TICKET, owner, market, long, qty, true, limit, false, 0, margin, salt, label)
// (its lock is the margin); a close order carries the whole ticket it closes:
//   close = Poseidon2(TAG_CLOSE, owner, market, long, qty, entry_px, margin, paid_long_0, paid_short_0, bucket, gen,
//                     salt, label)
use crate::{KIND_TICKET, note2};
use poseidon::poseidon2::Poseidon2;

global TAG_TICKET_AUX: Field = 12;
global TAG_CLOSE: Field = 14;
pub global MICRO: u128 = 1000000;

pub fn ticket_aux(long: bool, qty: u128, entry_px: u128, paid0: [u128; 2], bucket: u128, gen: u32) -> Field {
    Poseidon2::hash(
        [TAG_TICKET_AUX, long as Field, qty as Field, entry_px as Field, paid0[0] as Field, paid0[1] as Field, bucket as Field, gen as Field],
        8,
    )
}

/// The Ticket note itself; `margin` is in quote micro-units.
pub fn ticket_note(
    market: Field,
    long: bool,
    qty: u128,
    entry_px: u128,
    margin: u128,
    paid0: [u128; 2],
    bucket: u128,
    gen: u32,
    owner: Field,
    blinding: Field,
    label: Field,
) -> Field {
    note2(KIND_TICKET, market, margin, ticket_aux(long, qty, entry_px, paid0, bucket, gen), owner, blinding, label)
}

pub fn close_order(
    owner: Field,
    market: Field,
    long: bool,
    qty: u128,
    entry_px: u128,
    margin: u128,
    paid0: [u128; 2],
    bucket: u128,
    gen: u32,
    salt: Field,
    label: Field,
) -> Field {
    Poseidon2::hash(
        [
            TAG_CLOSE, owner, market, long as Field, qty as Field, entry_px as Field, margin as Field, paid0[0] as Field,
            paid0[1] as Field, bucket as Field, gen as Field, salt, label,
        ],
        13,
    )
}

fn ceil_div(a: u128, b: u128) -> u128 {
    (a + b - 1) / b
}

global BPS: u128 = 10000;

/// The price at which the position's value falls to `mm_bps` of its notional (funding aside), rounded towards entry:
/// a long's level  (entry − margin/qty) / (1 − mm), a short's (entry + margin/qty) / (1 + mm). 0 for a long whose margin
/// covers its whole notional (it is never liquidated).
pub fn liq_level(long: bool, qty: u128, entry_px: u128, margin: u128, mm_bps: u128) -> u128 {
    let cushion = margin * MICRO / qty; // the adverse move that eats the margin, floored: the level errs towards entry
    if long {
        if cushion >= entry_px { 0 } else { ceil_div((entry_px - cushion) * BPS, BPS - mm_bps) }
    } else {
        (entry_px + cushion) * BPS / (BPS + mm_bps)
    }
}

/// The position's bucket on a grid of `step` micro-USD: a long is liquidated at or below bucket · step, a short at or
/// above it. A long whose margin covers its whole notional never is (bucket 0).
pub fn liq_bucket(long: bool, qty: u128, entry_px: u128, margin: u128, step: u128, mm_bps: u128) -> u128 {
    let level = liq_level(long, qty, entry_px, margin, mm_bps);
    if long { ceil_div(level, step) } else { level / step }
}

/// What the ticket is worth at `exit_px` with the funding indexes at `paid`: margin plus gains minus losses, never
/// below zero.
pub fn ticket_value(long: bool, qty: u128, entry_px: u128, margin: u128, paid0: [u128; 2], exit_px: u128, paid: [u128; 2]) -> u128 {
    let up = exit_px > entry_px;
    let moved = if up { exit_px - entry_px } else { entry_px - exit_px };
    let favourable = up == long;
    let (mine, theirs) = if long { (paid[0] - paid0[0], paid[1] - paid0[1]) } else { (paid[1] - paid0[1], paid[0] - paid0[0]) };
    let gains = margin + (if favourable { qty * moved / MICRO } else { 0 }) + qty * theirs / MICRO;
    let losses = (if favourable { 0 } else { ceil_div(qty * moved, MICRO) }) + ceil_div(qty * mine, MICRO);
    if gains > losses { gains - losses } else { 0 }
}

/// Leverage at entry stays within `max_lev_x10` / 10: notional ≤ margin · leverage.
pub fn within_leverage(qty: u128, entry_px: u128, margin: u128, max_lev_x10: u128) -> bool {
    qty * entry_px / MICRO * 10 <= margin * max_lev_x10
}

// BTC at $60,000 (micro-USD), 0.5 BTC long with $3,000 of margin: 10x, zero at $54,000.
global E: u128 = 60000000000;
global Q: u128 = 500000;
global M: u128 = 3000000000;
global STEP: u128 = 300000000; // $300 grid (0.5%)

#[test]
fn a_long_is_worth_margin_plus_its_move() {
    assert(ticket_value(true, Q, E, M, [0, 0], E, [0, 0]) == M);
    assert(ticket_value(true, Q, E, M, [0, 0], 62000000000, [0, 0]) == M + 1000000000); // +$2,000 · 0.5
    assert(ticket_value(true, Q, E, M, [0, 0], 57000000000, [0, 0]) == M - 1500000000);
}

#[test]
fn the_loss_stops_at_the_margin() {
    assert(ticket_value(true, Q, E, M, [0, 0], 54000000000, [0, 0]) == 0); // exactly zero
    assert(ticket_value(true, Q, E, M, [0, 0], 40000000000, [0, 0]) == 0); // far below: still zero, never negative
    assert(ticket_value(false, Q, E, M, [0, 0], 90000000000, [0, 0]) == 0);
}

#[test]
fn a_short_gains_when_the_price_falls() {
    assert(ticket_value(false, Q, E, M, [0, 0], 58000000000, [0, 0]) == M + 1000000000);
}

#[test]
fn funding_moves_value_between_the_sides() {
    // longs paid $10 per BTC and shorts $4: a long owes 0.5 · 6 = $3, a short receives it
    assert(ticket_value(true, Q, E, M, [100, 200], E, [10000100, 4000200]) == M - 3000000);
    assert(ticket_value(false, Q, E, M, [100, 200], E, [10000100, 4000200]) == M + 3000000);
}

#[test]
fn rounding_favours_the_pool() {
    // 3 micro-units long, $1.000001 move: the gain floors, the loss ceils
    assert(ticket_value(true, 3, E, 100, [0, 0], E + 1000001, [0, 0]) == 100 + 3);
    assert(ticket_value(true, 3, E, 100, [0, 0], E - 1000001, [0, 0]) == 100 - 4);
}

#[test]
fn buckets_sit_one_step_towards_entry() {
    // the long's zero is $54,000: on a $300 grid that is bucket 180 ($54,000) exactly
    assert(liq_bucket(true, Q, E, M, STEP, 0) == 180);
    // $54,100 rounds up to the $54,300 edge: the ticket dies a little early, never late
    assert(liq_bucket(true, Q, E, M - 50000000, STEP, 0) == 181);
    // the short's zero is $66,000: bucket 220
    assert(liq_bucket(false, Q, E, M, STEP, 0) == 220);
    assert(liq_bucket(false, Q, E, M + 50000000, STEP, 0) == 220); // $66,100 rounds down to $66,000
    // a fully covered long (1x) never dies
    assert(liq_bucket(true, Q, E, 30000000000, STEP, 0) == 0);
}

#[test]
fn a_perp_is_liquidated_at_its_maintenance_level() {
    // 10x long from $60,000 with 1% maintenance: zero at $54,000, maintenance at 54,000 / 0.99 = $54,545.46 (rounded up)
    assert(liq_level(true, Q, E, M, 100) == 54545454546);
    assert(liq_bucket(true, Q, E, M, STEP, 100) == 182); // $54,600: one step early at most
    // and value there is about 1% of notional
    let v = ticket_value(true, Q, E, M, [0, 0], 54545454546, [0, 0]);
    assert((v >= 272727272) & (v <= 272727274));
    // a short: (66,000) / 1.01 = $65,346.53, rounded down; bucket $65,100
    assert(liq_level(false, Q, E, M, 100) == 65346534653);
    assert(liq_bucket(false, Q, E, M, STEP, 100) == 217);
}

#[test]
fn leverage_bound() {
    assert(within_leverage(Q, E, M, 100)); // 10x
    assert(!within_leverage(Q, E, M - 1, 100));
}

#[test]
fn the_aux_binds_the_generation() {
    assert(ticket_aux(true, Q, E, [0, 0], 180, 0) != ticket_aux(true, Q, E, [0, 0], 180, 1));
}

/// The same value as src/shielded/v2/tickets.ts (src/shielded/v2/tickets.check.ts).
#[test]
fn matches_the_typescript_hash() {
    assert(ticket_aux(true, Q, E, [7, 9], 180, 2) == AUX_FIXTURE);
}
global AUX_FIXTURE: Field = 0x0d93c8bbaafc37302d0c1bd5738a3cabe4128ea8235faebfcae0f5727b97baa2;

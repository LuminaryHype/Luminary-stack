// OutcomeCrossProof: a sealed call on one binary outcome market (HIP-4), fully collateralised. Orders buy or sell either
// side (YES = 0, NO = 1); a share of one side plus a share of the other is always worth exactly one quote token (the
// desk splits a complete set from one, or merges one into it). So every order is one order on YES:
//   buy YES  at ≤ L      →  a YES buy at L                 sell YES at ≥ L  →  a YES sell at L
//   buy NO   at ≤ L      →  a YES sell at 1 − L            sell NO  at ≥ L  →  a YES buy at 1 − L
// and the call is V1's call auction on YES (auction_clear_v2: grid, curve, p*, tie-breaks, pro-rata fills with largest
// remainders, sharded with a hashed running state), over the whole price range: band 0.00005–0.99995 around 0.50 (the
// tie-break reference). A side's price is p* for YES and 1 − p* for NO. Quantities are whole shares and prices micro-USD
// per share, so every cost and proceeds is exact; fees (rounded up) are the only rounding.
// Collateral: what YES buyers and NO buyers pay, less what sellers receive, is exactly the complete sets the call creates
// (yes bought − yes sold = no bought − no sold = k, paid − received = k · 1 USDC): the desk splits k sets with it, or
// merges −k and pays the sellers from them. The last shard publishes the four share totals and both quote totals.
// No rolls: an unfilled remainder comes back.
use luminary::{FEE_LABEL, blind};
use luminary_v2::{KIND_MARGIN, note2};
use luminary_v2::outcome::{outcome_note, outcome_order};
use poseidon::poseidon2::Poseidon2;

global N: u32 = 64;
global SHARDS: u32 = 4;
global K: u32 = SHARDS * N + 2;
global BPS: u128 = 10000;
global ONE: u128 = 1000000; // one share at most pays one quote token: micro-USD
global REF: u128 = 500000;
global LO: u128 = 50; // REF · (BPS − 9999) / BPS
global HI: u128 = 999950; // REF · (BPS + 9999) / BPS
global TAG_STATE: Field = 21;
global SL: u32 = 34 + 3 * K;

pub struct Order {
    owner: Field,
    salt: Field,
    side: u32, // 0 YES, 1 NO
    buy: bool, // the order's own direction on its side
    qty: u128, // shares
    has_limit: bool,
    limit_usd: u128, // micro-USD per share of its side
    lock: u128, // quote micro-units for a buy, shares (= qty) for a sell
    label: Field,
}

pub struct State {
    shard: u32,
    p_star: u128,
    volume: u128,
    grid_len: u32,
    grid: [u128; K],
    claims: [u128; 4],
    cut_rem: [u128; 4],
    cut_idx: [u32; 4],
    buy_mass: [u128; K],
    sell_mass: [u128; K],
    buy_above: u128,
    sell_below: u128,
    sums: [u128; 8],
    fee_sum: u128,
    paid: u128,
    received: u128,
    out: [u128; 4], // filled shares: yes bought, yes sold, no bought, no sold
}

pub fn hash_state(s: State) -> Field {
    let mut f: [Field; SL] = [0; SL];
    f[0] = TAG_STATE;
    f[1] = s.shard as Field;
    f[2] = s.p_star as Field;
    f[3] = s.volume as Field;
    f[4] = s.grid_len as Field;
    for j in 0..4 {
        f[5 + j] = s.claims[j] as Field;
        f[9 + j] = s.cut_rem[j] as Field;
        f[13 + j] = s.cut_idx[j] as Field;
        f[30 + j] = s.out[j] as Field;
    }
    for j in 0..8 {
        f[17 + j] = s.sums[j] as Field;
    }
    f[25] = s.buy_above as Field;
    f[26] = s.sell_below as Field;
    f[27] = s.fee_sum as Field;
    f[28] = s.paid as Field;
    f[29] = s.received as Field;
    for j in 0..K {
        f[34 + j] = s.grid[j] as Field;
        f[34 + K + j] = s.buy_mass[j] as Field;
        f[34 + 2 * K + j] = s.sell_mass[j] as Field;
    }
    Poseidon2::hash(f, SL)
}

fn fresh(s: State) -> bool {
    let mut empty = (s.shard == 0) & (s.buy_above == 0) & (s.sell_below == 0);
    empty &= (s.fee_sum == 0) & (s.paid == 0) & (s.received == 0);
    for j in 0..8 {
        empty &= s.sums[j] == 0;
    }
    for j in 0..4 {
        empty &= s.out[j] == 0;
    }
    for j in 0..K {
        empty &= (s.buy_mass[j] == 0) & (s.sell_mass[j] == 0);
    }
    empty
}

fn ceil_div(a: u128, b: u128) -> u128 {
    (a + b - 1) / b
}

fn min(a: u128, b: u128) -> u128 {
    if a < b { a } else { b }
}

fn nonzero(x: u128) -> u128 {
    if x == 0 { 1 } else { x }
}

fn gap(a: u128, b: u128) -> u128 {
    if a > b { a - b } else { b - a }
}

fn ranks_above(rem_a: u128, a: u32, rem_b: u128, b: u32) -> bool {
    (rem_a > rem_b) | ((rem_a == rem_b) & (a < b))
}

/// auction_clear_v2's allocate: pro rata + largest remainder per YES side, the units at or above the side's cut.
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
        let (t_rem, t_idx) = (cut_rem[side], cut_idx[side]);
        let slot = base + i;
        if bonus[i] {
            assert(rem > 0);
            assert(ranks_above(rem, slot, t_rem, t_idx) | ((rem == t_rem) & (slot == t_idx)));
        } else {
            assert(ranks_above(t_rem, t_idx, rem, slot));
        }
    }
    (filled, sums)
}

/// An order as a YES order: (is a YES buy, effective YES limit, size).
fn on_yes(o: Order, fee_bps: u128) -> (bool, u128, u128) {
    let limit = min(o.limit_usd, ONE);
    // the most a buy can pay per share of its side, fee included (V1's effective limit with the quote at 1)
    let afford = (o.lock * BPS / (BPS + fee_bps)) / nonzero(o.qty);
    let side_limit = if o.buy {
        if o.has_limit { min(limit, afford) } else { afford }
    } else if o.has_limit {
        limit
    } else {
        0
    };
    let size = if o.buy { o.qty } else { min(o.qty, o.lock) };
    if o.side == 0 {
        (o.buy, side_limit, size)
    } else if o.buy {
        // a NO buy pays 1 − p: it sells YES at no less than 1 − its limit
        (false, ONE - min(side_limit, ONE), size)
    } else if o.has_limit {
        (true, ONE - limit, size)
    } else {
        (true, ONE, size)
    }
}

fn step(
    orders: [Order; N],
    grid_idx: [u32; N],
    bonus1: [bool; N],
    bonus2: [bool; N],
    prev: State,
    market: Field,
    quote_token: Field,
    quote_unit: u128,
    fee_bps: u128,
    commitments: [Field; N],
    fills: [Field; N],
    residuals: [Field; N],
) -> State {
    let p_star = prev.p_star;
    let volume = prev.volume;
    let base = prev.shard * N;
    let mut next = prev;

    // 0. every slot is empty or exactly its committed order; each order on the YES curve
    let mut active: [bool; N] = [false; N];
    let mut buy: [bool; N] = [false; N];
    let mut eff: [u128; N] = [0; N];
    let mut size: [u128; N] = [0; N];
    for i in 0..N {
        let o = orders[i];
        active[i] = commitments[i] != 0;
        if active[i] {
            assert(o.side < 2);
            assert(
                commitments[i]
                    == outcome_order(o.owner, market, o.side, o.buy, o.qty, o.has_limit, o.limit_usd, o.lock, o.salt, o.label),
            );
            let (b, e, s) = on_yes(o, fee_bps);
            buy[i] = b;
            eff[i] = e;
            size[i] = s;
            if s > 0 {
                if (e >= LO) & (e <= HI) {
                    let g = grid_idx[i];
                    assert(g < prev.grid_len);
                    assert(prev.grid[g] == e);
                    if b {
                        next.buy_mass[g] += s;
                    } else {
                        next.sell_mass[g] += s;
                    }
                } else if e > HI {
                    if b {
                        next.buy_above += s;
                    }
                } else if !b {
                    next.sell_below += s;
                }
            }
        }
    }

    // 1. fills on YES: strictly better first, then at p*, against the call's totals
    let mut better: [u128; N] = [0; N];
    let mut at: [u128; N] = [0; N];
    for i in 0..N {
        if buy[i] {
            if eff[i] > p_star {
                better[i] = size[i];
                next.sums[0] += size[i];
            } else if eff[i] == p_star {
                at[i] = size[i];
                next.sums[2] += size[i];
            }
        } else if eff[i] < p_star {
            better[i] = size[i];
            next.sums[1] += size[i];
        } else if eff[i] == p_star {
            at[i] = size[i];
            next.sums[3] += size[i];
        }
    }
    let c = prev.claims;
    let buy_first = min(c[0], volume);
    let sell_first = min(c[1], volume);
    let (f1, s1) = allocate(
        better,
        buy,
        [c[0], c[1]],
        [buy_first, sell_first],
        bonus1,
        [prev.cut_rem[0], prev.cut_rem[1]],
        [prev.cut_idx[0], prev.cut_idx[1]],
        base,
    );
    let (f2, s2) = allocate(
        at,
        buy,
        [c[2], c[3]],
        [volume - buy_first, volume - sell_first],
        bonus2,
        [prev.cut_rem[2], prev.cut_rem[3]],
        [prev.cut_idx[2], prev.cut_idx[3]],
        base,
    );
    next.sums[4] += s1[0];
    next.sums[5] += s1[1];
    next.sums[6] += s2[0];
    next.sums[7] += s2[1];

    // 2. outputs on each order's own side, at its side's price
    for i in 0..N {
        let o = orders[i];
        if active[i] {
            let q = f1[i] + f2[i];
            let price = if o.side == 0 { p_star } else { ONE - p_star };
            let value = q * price;
            let fee = ceil_div(value * fee_bps, BPS);
            next.fee_sum += fee;
            let (fill, residual) = if o.buy {
                next.paid += value;
                next.out[o.side * 2] += q;
                (
                    outcome_note(market, o.side, q, o.owner, blind(o.salt, 0), o.label),
                    note2(KIND_MARGIN, quote_token, (o.lock - value - fee) * quote_unit, 0, o.owner, blind(o.salt, 1), o.label),
                )
            } else {
                next.received += value;
                next.out[o.side * 2 + 1] += q;
                (
                    note2(KIND_MARGIN, quote_token, (value - fee) * quote_unit, 0, o.owner, blind(o.salt, 0), o.label),
                    outcome_note(market, o.side, o.lock - q, o.owner, blind(o.salt, 1), o.label),
                )
            };
            assert(fills[i] == fill);
            assert(residuals[i] == residual);
        } else {
            assert(fills[i] == 0);
            assert(residuals[i] == 0);
        }
    }
    next.shard = prev.shard + 1;
    next
}

/// The last shard: auction_clear_v2's checks on the YES curve.
fn finish(s: State, p_idx: u32) {
    let len = s.grid_len;
    assert((len >= 1) & (len <= K));
    assert(s.grid[0] == LO);
    assert(s.grid[len - 1] == HI);
    for j in 1..K {
        if j < len {
            assert(s.grid[j - 1] < s.grid[j]);
            if j + 1 < len {
                assert(s.buy_mass[j] + s.sell_mass[j] > 0);
            }
        }
    }
    let mut d: [u128; K] = [0; K];
    let mut sp: [u128; K] = [0; K];
    let mut demand = s.buy_above;
    let mut supply = s.sell_below;
    for t in 0..K {
        let j = K - 1 - t;
        if j < len {
            demand += s.buy_mass[j];
        }
        d[j] = demand;
        if t < len {
            supply += s.sell_mass[t];
        }
        sp[t] = supply;
    }
    assert(p_idx < len);
    assert(s.grid[p_idx] == s.p_star);
    let volume = min(d[p_idx], sp[p_idx]);
    assert(volume == s.volume);
    let imbalance = gap(d[p_idx], sp[p_idx]);
    let distance = gap(s.p_star, REF);
    for j in 0..K {
        if j < len {
            let price = s.grid[j];
            let v = min(d[j], sp[j]);
            assert(v <= volume);
            if v == volume {
                let im = gap(d[j], sp[j]);
                assert(imbalance <= im);
                if im == imbalance {
                    let dist = gap(price, REF);
                    assert(distance <= dist);
                    if dist == distance {
                        assert(s.p_star <= price);
                    }
                }
            }
        }
    }
    for j in 0..4 {
        assert(s.sums[j] == s.claims[j]);
    }
    let buy_first = min(s.claims[0], volume);
    let sell_first = min(s.claims[1], volume);
    assert(s.sums[4] == buy_first);
    assert(s.sums[5] == sell_first);
    assert(s.sums[6] == volume - buy_first);
    assert(s.sums[7] == volume - sell_first);
    // complete sets: YES bought plus NO sold is the YES demand filled, YES sold plus NO bought the supply; what the
    // buyers paid less what the sellers received is exactly the sets created (or, negative, merged)
    assert(s.out[0] + s.out[3] == volume);
    assert(s.out[1] + s.out[2] == volume);
    assert(s.paid + s.out[1] * ONE == s.received + s.out[0] * ONE);
}

fn main(
    orders: [Order; N],
    grid_idx: [u32; N],
    bonus1: [bool; N],
    bonus2: [bool; N],
    prev: State,
    p_idx: u32,
    fee_blinding: Field,
    market: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    fee_bps: pub u128,
    p_star: pub u128,
    crossed_qty: pub u128,
    commitments: pub [Field; N],
    fills: pub [Field; N],
    residuals: pub [Field; N],
    fee_owner: pub Field,
    fee_note: pub Field,
    state_in: pub Field,
    state_out: pub Field,
    last: pub bool,
    totals: pub [u128; 6], // last shard: yes bought, yes sold, no bought, no sold (shares), paid, received (quote micro-units)
) {
    assert(fee_bps < BPS);
    if state_in == 0 {
        assert(fresh(prev));
    } else {
        assert(hash_state(prev) == state_in);
    }
    assert(prev.shard < SHARDS);
    assert(prev.p_star == p_star);
    assert(prev.volume == crossed_qty);

    let next = step(orders, grid_idx, bonus1, bonus2, prev, market, quote_token, quote_unit, fee_bps, commitments, fills, residuals);
    assert(hash_state(next) == state_out);

    if last {
        finish(next, p_idx);
        // ponytail: fee_blinding is the prover's; a third-party prover must hand it to the fee owner off chain.
        assert(fee_note == note2(KIND_MARGIN, quote_token, next.fee_sum * quote_unit, 0, fee_owner, fee_blinding, FEE_LABEL));
        let t = [next.out[0], next.out[1], next.out[2], next.out[3], next.paid, next.received];
        for j in 0..6 {
            assert(totals[j] == t[j]);
        }
    } else {
        assert(fee_note == 0);
        for j in 0..6 {
            assert(totals[j] == 0);
        }
    }
}

// --- tests: fee 10 bps. YES buy 10 at ≤ $0.62 (lock $6.30); NO buy 6 at ≤ $0.40 (lock $2.50), a YES sell at ≥ $0.60;
// YES sell 3 at ≥ $0.55. On YES: demand 10 up to $0.62, supply 3 from $0.55 and 9 from $0.60. $0.60 and $0.62 both cross
// 9 with imbalance 1; $0.60 is nearer $0.50: p* = $0.60, the YES buyer fills 9 of 10 pro rata. Six complete sets.
global USDC: Field = 0x7e8;
global MKT: Field = 6;
global FEE_OWNER: Field = 424242;
global MAX: u128 = 0xffffffffffffffffffffffffffffffff;
global EMPTY: Order = Order { owner: 0, salt: 0, side: 0, buy: false, qty: 0, has_limit: false, limit_usd: 0, lock: 0, label: 0 };

struct Case {
    orders: [Order; N],
    grid_idx: [u32; N],
    commitments: [Field; N],
    fills: [Field; N],
    residuals: [Field; N],
}

fn commit(o: Order) -> Field {
    outcome_order(o.owner, MKT, o.side, o.buy, o.qty, o.has_limit, o.limit_usd, o.lock, o.salt, o.label)
}

fn case() -> Case {
    let mut c = Case { orders: [EMPTY; N], grid_idx: [0; N], commitments: [0; N], fills: [0; N], residuals: [0; N] };
    c.orders[0] = Order { owner: 11, salt: 1, side: 0, buy: true, qty: 10, has_limit: true, limit_usd: 620000, lock: 6300000, label: 101 };
    c.orders[1] = Order { owner: 12, salt: 2, side: 1, buy: true, qty: 6, has_limit: true, limit_usd: 400000, lock: 2500000, label: 102 };
    c.orders[2] = Order { owner: 13, salt: 3, side: 0, buy: false, qty: 3, has_limit: true, limit_usd: 550000, lock: 3, label: 103 };
    c.grid_idx[0] = 3;
    c.grid_idx[1] = 2;
    c.grid_idx[2] = 1;
    for i in 0..3 {
        c.commitments[i] = commit(c.orders[i]);
    }
    // 9 YES at $0.60 = $5.40 + $0.0054 fee from $6.30
    c.fills[0] = outcome_note(MKT, 0, 9, 11, blind(1, 0), 101);
    c.residuals[0] = note2(KIND_MARGIN, USDC, 894600, 0, 11, blind(1, 1), 101);
    // 6 NO at $0.40 = $2.40 + $0.0024 from $2.50
    c.fills[1] = outcome_note(MKT, 1, 6, 12, blind(2, 0), 102);
    c.residuals[1] = note2(KIND_MARGIN, USDC, 97600, 0, 12, blind(2, 1), 102);
    // 3 YES sold at $0.60 = $1.80 − $0.0018
    c.fills[2] = note2(KIND_MARGIN, USDC, 1798200, 0, 13, blind(3, 0), 103);
    c.residuals[2] = outcome_note(MKT, 0, 0, 13, blind(3, 1), 103);
    c
}

fn claims(p_star: u128) -> State {
    let mut g: [u128; K] = [0; K];
    let grid = [50, 550000, 600000, 620000, 999950];
    for j in 0..5 {
        g[j] = grid[j];
    }
    State {
        shard: 0, p_star, volume: 9, grid_len: 5, grid: g, claims: [10, 3, 0, 6], cut_rem: [MAX, MAX, MAX, MAX], cut_idx: [0; 4],
        buy_mass: [0; K], sell_mass: [0; K], buy_above: 0, sell_below: 0, sums: [0; 8], fee_sum: 0, paid: 0, received: 0, out: [0; 4],
    }
}

global TOTALS: [u128; 6] = [9, 3, 6, 0, 7800000, 1800000];

fn run(c: Case, prev: State, p_idx: u32, totals: [u128; 6]) {
    let next = step(c.orders, c.grid_idx, [false; N], [false; N], prev, MKT, USDC, 1, 10, c.commitments, c.fills, c.residuals);
    main(
        c.orders, c.grid_idx, [false; N], [false; N], prev, p_idx, 777, MKT, USDC, 1, 10, prev.p_star, prev.volume, c.commitments,
        c.fills, c.residuals, FEE_OWNER, note2(KIND_MARGIN, USDC, 9600, 0, FEE_OWNER, 777, FEE_LABEL), 0, hash_state(next), true,
        totals,
    );
}

#[test]
fn yes_and_no_cross_at_one_price_and_the_sets_add_up() {
    run(case(), claims(600000), 2, TOTALS);
}

#[test(should_fail)]
fn p_star_is_the_volume_winner_nearest_the_middle() {
    // $0.62 crosses as much but is further from $0.50 (fills rebuilt at $0.62 would be honest for that price)
    run(case(), claims(620000), 3, TOTALS);
}

#[test(should_fail)]
fn a_no_buyer_pays_one_minus_p() {
    let mut c = case();
    c.residuals[1] = note2(KIND_MARGIN, USDC, 2500000 - 3600000 / 10, 0, 12, blind(2, 1), 102);
    run(c, claims(600000), 2, TOTALS);
}

#[test(should_fail)]
fn the_totals_are_the_calls() {
    run(case(), claims(600000), 2, [9, 3, 6, 0, 7800000, 1800001]);
}

#[test(should_fail)]
fn a_buyer_cannot_receive_the_other_side() {
    let mut c = case();
    c.fills[0] = outcome_note(MKT, 1, 9, 11, blind(1, 0), 101);
    run(c, claims(600000), 2, TOTALS);
}

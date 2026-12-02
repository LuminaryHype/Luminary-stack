// AuctionClearProof V2: V1's call auction (circuits/auction_clear, src/server/luminary/engine/clearing.ts) over more
// orders than one proof holds. A call's orders sit in shards of N slots, in slot order; one proof per shard. Every
// shard proves its own orders' fills and outputs at the call's single price p*, and carries the call's running state
// from the previous shard to the next as a hash (state_in -> state_out). The last shard proves, from the state the
// shards built together, that p* is the price V1 would have chosen over all of the call's orders.
// Same rules as V1 (band, effective limits, candidates, p* and its tie-breaks, fills, largest-remainder rounding with
// ties to the earliest slot, roll or refund, one fee note). A slot's place in the call is shard · N + its index.
//
// How one price is proven across shards:
//   grid       the call's candidate prices, strictly increasing: the lower band edge, every effective limit inside the
//              band, the upper band edge (at most SHARDS · N + 2). Each in-band order names its grid entry; the last
//              shard checks every interior entry carries an order, so the grid is exactly V1's candidate set.
//   curve      each order adds its size at its grid entry (buy_mass / sell_mass); buys above the band and sells below
//              it add everywhere (buy_above / sell_below). Then D(grid[j]) = buy_above + Σ buy_mass[k ≥ j] and
//              S(grid[j]) = sell_below + Σ sell_mass[k ≤ j], so the last shard has V1's D and S at every candidate.
//   claims     p*, the volume, each side's better and at-p* totals and the four rounding cuts are fixed in the first
//              shard's state and used by every shard (pro-rata shares need the call's totals). The last shard checks
//              each claim against what the shards actually added up. Nothing a shard outputs counts until then:
//              the pool applies a call's outputs only after its last shard verifies.
// The first shard has state_in = 0 and starts from empty sums; every later shard opens exactly the previous state.
use luminary::{FEE_LABEL, blind};
use luminary_v2::{KIND_ASSET, note2, order2};
use poseidon::poseidon2::Poseidon2;

global N: u32 = 64; // order slots per shard
global SHARDS: u32 = 4; // the most shards in a call: the pool caps a call at SHARDS · N orders
global K: u32 = SHARDS * N + 2; // grid capacity: every order's effective limit plus both band edges
global BPS: u128 = 10000;
global MAX_PRICE: u128 = 0x1000000000000; // 2^48 micro-USD (order_validity_v2 bounds limits the same way)
global TAG_STATE: Field = 11;
global SL: u32 = 30 + 3 * K; // fields in a hashed state

pub struct Order {
    owner: Field,
    salt: Field,
    buy: bool,
    qty: u128, // open quantity, asset micro-units
    has_limit: bool, // false = at-auction
    limit_usd: u128,
    roll: bool,
    rolls_left: u32,
    lock: u128, // quote micro-units for a buy, asset micro-units (= qty) for a sell
    label: Field,
}

/// The call's running state between shards.
pub struct State {
    shard: u32, // shards done
    p_star: u128, // claim
    volume: u128, // claim
    grid_len: u32,
    grid: [u128; K],
    claims: [u128; 4], // [buy better, sell better, buy at p*, sell at p*] call totals
    cut_rem: [u128; 4], // rounding cuts: [better buy, better sell, at buy, at sell]
    cut_idx: [u32; 4],
    buy_mass: [u128; K],
    sell_mass: [u128; K],
    buy_above: u128,
    sell_below: u128,
    sums: [u128; 8], // added so far: tiers [better buy, better sell, at buy, at sell], fills [better buy, better sell, at buy, at sell]
    fee_sum: u128,
    paid: u128, // buyers' quote, rounded up
    received: u128, // sellers' quote, rounded down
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
        f[30 + j] = s.grid[j] as Field;
        f[30 + K + j] = s.buy_mass[j] as Field;
        f[30 + 2 * K + j] = s.sell_mass[j] as Field;
    }
    Poseidon2::hash(f, SL)
}

/// A first shard's state: claims only, nothing added yet.
fn fresh(s: State) -> bool {
    let mut empty = (s.shard == 0) & (s.buy_above == 0) & (s.sell_below == 0);
    empty &= (s.fee_sum == 0) & (s.paid == 0) & (s.received == 0);
    for j in 0..8 {
        empty &= s.sums[j] == 0;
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

/// Largest-remainder ordering: remainder descending, then earliest slot of the call.
fn ranks_above(rem_a: u128, a: u32, rem_b: u128, b: u32) -> bool {
    (rem_a > rem_b) | ((rem_a == rem_b) & (a < b))
}

/// This shard's part of splitting the call's targets [buy, sell] over the call's totals [buy, sell] (V1's allocate):
/// everything on a side whose total equals its target, pro rata + largest remainder otherwise. The rounding units sit
/// at or above the side's cut, the rest below it; the last shard checks the units add up, so they are exactly the
/// call's largest remainders. Returns the fills and what they add per side.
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
            assert(rem > 0); // a unit only where the exact share has a fractional part, so a fill stays <= its quantity
            assert(ranks_above(rem, slot, t_rem, t_idx) | ((rem == t_rem) & (slot == t_idx)));
        } else {
            assert(ranks_above(t_rem, t_idx, rem, slot));
        }
    }
    (filled, sums)
}

/// One shard: its orders on the curve, their fills at p*, their outputs. Returns the state after it.
fn step(
    orders: [Order; N],
    grid_idx: [u32; N],
    bonus1: [bool; N],
    bonus2: [bool; N],
    prev: State,
    asset: Field,
    unit: u128,
    quote_token: Field,
    quote_unit: u128,
    lo: u128,
    hi: u128,
    quote_usd: u128,
    fee_bps: u128,
    commitments: [Field; N],
    fills: [Field; N],
    residuals: [Field; N],
    rolls: [bool; N],
    roll_allowed: bool,
) -> State {
    let p_star = prev.p_star;
    let volume = prev.volume;
    let base = prev.shard * N;
    let mut next = prev;

    // 0. every slot is empty or exactly its committed order; each order's size and effective limit, on the curve
    let mut active: [bool; N] = [false; N];
    let mut buy: [bool; N] = [false; N];
    let mut eff: [u128; N] = [0; N];
    let mut size: [u128; N] = [0; N]; // 0 = takes no part
    for i in 0..N {
        let o = orders[i];
        active[i] = commitments[i] != 0;
        buy[i] = o.buy;
        if active[i] {
            assert(
                commitments[i]
                    == order2(KIND_ASSET, o.owner, asset, o.buy, o.qty, o.has_limit, o.limit_usd, o.roll, o.rolls_left, o.lock, o.salt, o.label),
            );
            if o.buy {
                // the highest price at which the lock pays for the whole order plus its fee
                let budget = o.lock * BPS / (BPS + fee_bps);
                let afford = budget * quote_usd / nonzero(o.qty);
                eff[i] = if o.has_limit { min(o.limit_usd, afford) } else { afford };
                size[i] = o.qty;
            } else {
                eff[i] = if o.has_limit { o.limit_usd } else { 0 };
                size[i] = min(o.qty, o.lock);
            }
            if size[i] > 0 {
                if (eff[i] >= lo) & (eff[i] <= hi) {
                    let g = grid_idx[i];
                    assert(g < prev.grid_len);
                    assert(prev.grid[g] == eff[i]);
                    if o.buy {
                        next.buy_mass[g] += size[i];
                    } else {
                        next.sell_mass[g] += size[i];
                    }
                } else if eff[i] > hi {
                    if o.buy {
                        next.buy_above += size[i];
                    }
                } else if !o.buy {
                    next.sell_below += size[i];
                }
            }
        }
    }

    // 1. fills: strictly better orders first, then the orders at p*, both against the call's totals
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

    // 2. outputs, fees, roll or refund
    for i in 0..N {
        let o = orders[i];
        let q = f1[i] + f2[i];
        let rest = o.qty - q;
        let roll = active[i] & (rest > 0) & o.roll & (o.rolls_left > 0) & roll_allowed;
        assert(rolls[i] == roll);
        if active[i] {
            let value = q * p_star;
            let (fill, left) = if o.buy {
                let pay = ceil_div(value, quote_usd);
                let fee = ceil_div(pay * fee_bps, BPS);
                next.paid += pay;
                next.fee_sum += fee;
                (note2(KIND_ASSET, asset, q * unit, 0, o.owner, blind(o.salt, 0), o.label), o.lock - pay - fee)
            } else {
                let proceeds = value / quote_usd;
                let fee = ceil_div(proceeds * fee_bps, BPS);
                next.received += proceeds;
                next.fee_sum += fee;
                (note2(KIND_ASSET, quote_token, (proceeds - fee) * quote_unit, 0, o.owner, blind(o.salt, 0), o.label), o.lock - q)
            };
            assert(fills[i] == fill);

            let residual = if roll {
                order2(KIND_ASSET, o.owner, asset, o.buy, rest, o.has_limit, o.limit_usd, o.roll, o.rolls_left - 1, left, blind(o.salt, 2), o.label)
            } else if o.buy {
                note2(KIND_ASSET, quote_token, left * quote_unit, 0, o.owner, blind(o.salt, 1), o.label)
            } else {
                note2(KIND_ASSET, asset, left * unit, 0, o.owner, blind(o.salt, 1), o.label)
            };
            assert(residuals[i] == residual);
        } else {
            assert(fills[i] == 0);
            assert(residuals[i] == 0);
        }
    }
    next.shard = prev.shard + 1;
    next
}

/// The last shard: the grid is V1's candidate set, p* wins over every candidate, and every claim is what the shards added.
fn finish(s: State, p_idx: u32, lo: u128, hi: u128, ref_usd: u128) {
    let len = s.grid_len;
    assert((len >= 1) & (len <= K));
    assert(s.grid[0] == lo);
    assert(s.grid[len - 1] == hi);
    for j in 1..K {
        if j < len {
            assert(s.grid[j - 1] < s.grid[j]);
            if j + 1 < len {
                assert(s.buy_mass[j] + s.sell_mass[j] > 0); // an interior price is some order's effective limit
            }
        }
    }

    // D and S at every grid price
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

    // p* is a candidate, maximizes the volume over every candidate, and wins the tie-breaks
    assert(p_idx < len);
    assert(s.grid[p_idx] == s.p_star);
    let volume = min(d[p_idx], sp[p_idx]);
    assert(volume == s.volume);
    let imbalance = gap(d[p_idx], sp[p_idx]);
    let distance = gap(s.p_star, ref_usd);
    for j in 0..K {
        if j < len {
            let price = s.grid[j];
            let v = min(d[j], sp[j]);
            assert(v <= volume);
            if v == volume {
                let im = gap(d[j], sp[j]);
                assert(imbalance <= im);
                if im == imbalance {
                    let dist = gap(price, ref_usd);
                    assert(distance <= dist);
                    if dist == distance {
                        assert(s.p_star <= price);
                    }
                }
            }
        }
    }

    // the claimed tiers are the call's, and the fills add up to the volume on both sides
    for j in 0..4 {
        assert(s.sums[j] == s.claims[j]);
    }
    let buy_first = min(s.claims[0], volume);
    let sell_first = min(s.claims[1], volume);
    assert(s.sums[4] == buy_first);
    assert(s.sums[5] == sell_first);
    assert(s.sums[6] == volume - buy_first);
    assert(s.sums[7] == volume - sell_first);
}

fn main(
    orders: [Order; N],
    grid_idx: [u32; N], // each in-band order's grid entry
    bonus1: [bool; N], // rounding units among the strictly better orders
    bonus2: [bool; N], // rounding units among the orders at p*
    prev: State,
    p_idx: u32, // last shard: p*'s grid entry
    fee_blinding: Field,
    asset: pub Field,
    unit: pub u128, // asset base units per micro-unit
    quote_token: pub Field,
    quote_unit: pub u128,
    ref_usd: pub u128, // pinned reference, micro-USD per asset token
    cap_bps: pub u128, // band half-width
    quote_usd: pub u128, // pinned quote price, micro-USD per quote token
    fee_bps: pub u128,
    p_star: pub u128,
    crossed_qty: pub u128,
    commitments: pub [Field; N], // this shard's slots in order; 0 = empty or cancelled slot
    fills: pub [Field; N],
    residuals: pub [Field; N],
    rolls: pub [bool; N],
    fee_owner: pub Field,
    fee_note: pub Field, // last shard only; 0 before
    roll_allowed: pub bool,
    state_in: pub Field, // 0 = the call's first shard
    state_out: pub Field,
    last: pub bool,
) {
    assert(fee_bps < BPS);
    assert(cap_bps < BPS);
    assert((ref_usd > 0) & (ref_usd < MAX_PRICE));
    assert((quote_usd > 0) & (quote_usd < MAX_PRICE));
    let lo = ref_usd * (BPS - cap_bps) / BPS;
    let hi = ref_usd * (BPS + cap_bps) / BPS;

    if state_in == 0 {
        assert(fresh(prev));
    } else {
        assert(hash_state(prev) == state_in);
    }
    assert(prev.shard < SHARDS);
    assert(prev.p_star == p_star);
    assert(prev.volume == crossed_qty);

    let next = step(
        orders, grid_idx, bonus1, bonus2, prev, asset, unit, quote_token, quote_unit, lo, hi, quote_usd, fee_bps, commitments,
        fills, residuals, rolls, roll_allowed,
    );
    assert(hash_state(next) == state_out);

    if last {
        finish(next, p_idx, lo, hi, ref_usd);
        // fees plus the buyer-ceil / seller-floor dust
        // ponytail: fee_blinding is the prover's; a third-party prover must hand it to the fee owner off chain.
        let fees = next.fee_sum + next.paid - next.received;
        assert(fee_note == note2(KIND_ASSET, quote_token, fees * quote_unit, 0, fee_owner, fee_blinding, FEE_LABEL));
    } else {
        assert(fee_note == 0);
    }
}

// --- tests: V1's scenario split over two shards. UETH at ref $250, cap 5% (band $237.50–$262.50), quote TQ at $1.00,
// fee 5 bps. Shard 0: buy 3 @ $255 (lock $900). Shard 1: sell 2 @ $245 rolling, sell 2 at-auction. p* = $245, V = 3.

global UETH: Field = 0xc9f9;
global TQ: Field = 0x7e;
global UNIT: u128 = 1000000000000;
global REF: u128 = 250000000;
global LO: u128 = 237500000;
global HI: u128 = 262500000;
global FEE_OWNER: Field = 424242;
global MAX: u128 = 0xffffffffffffffffffffffffffffffff;
global A: Field = 0; // KIND_ASSET
global EMPTY: Order =
    Order { owner: 0, salt: 0, buy: false, qty: 0, has_limit: false, limit_usd: 0, roll: false, rolls_left: 0, lock: 0, label: 0 };

fn limit(owner: Field, salt: Field, buy: bool, qty: u128, limit_usd: u128, roll: bool, rolls_left: u32, lock: u128) -> Order {
    Order { owner, salt, buy, qty, has_limit: limit_usd != 0, limit_usd, roll, rolls_left, lock, label: salt + 100 }
}

fn commit(o: Order) -> Field {
    order2(A, o.owner, UETH, o.buy, o.qty, o.has_limit, o.limit_usd, o.roll, o.rolls_left, o.lock, o.salt, o.label)
}

/// The claims every shard starts from, on the grid `grid` (first `len` entries).
fn claims(grid: [u128; 5], len: u32) -> State {
    let mut g: [u128; K] = [0; K];
    for j in 0..5 {
        g[j] = grid[j];
    }
    State {
        shard: 0, p_star: 245000000, volume: 3000000, grid_len: len, grid: g, claims: [3000000, 2000000, 0, 2000000],
        cut_rem: [MAX, MAX, MAX, MAX], cut_idx: [0, 0, 0, 0], buy_mass: [0; K], sell_mass: [0; K], buy_above: 0, sell_below: 0,
        sums: [0; 8], fee_sum: 0, paid: 0, received: 0,
    }
}

global GRID: [u128; 5] = [237500000, 245000000, 255000000, 262500000, 0];

struct Shard {
    orders: [Order; N],
    grid_idx: [u32; N],
    commitments: [Field; N],
    fills: [Field; N],
    residuals: [Field; N],
    rolls: [bool; N],
}

fn shard0() -> Shard {
    let mut s = Shard { orders: [EMPTY; N], grid_idx: [0; N], commitments: [0; N], fills: [0; N], residuals: [0; N], rolls: [false; N] };
    s.orders[0] = limit(11, 1, true, 3000000, 255000000, false, 0, 900000000);
    s.grid_idx[0] = 2;
    s.commitments[0] = commit(s.orders[0]);
    // 3 at $245 = 735 TQ + 0.3675 fee from 900
    s.fills[0] = note2(A, UETH, 3000000 * UNIT, 0, 11, blind(1, 0), 101);
    s.residuals[0] = note2(A, TQ, 164632500, 0, 11, blind(1, 1), 101);
    s
}

fn shard1() -> Shard {
    let mut s = Shard { orders: [EMPTY; N], grid_idx: [0; N], commitments: [0; N], fills: [0; N], residuals: [0; N], rolls: [false; N] };
    s.orders[0] = limit(12, 2, false, 2000000, 245000000, true, 3, 2000000);
    s.orders[1] = limit(13, 3, false, 2000000, 0, false, 0, 2000000);
    s.grid_idx[0] = 1;
    s.commitments[0] = commit(s.orders[0]);
    s.commitments[1] = commit(s.orders[1]);
    // $245 seller: 1 filled for 245 − 0.1225, 1 rolls with one roll fewer
    s.fills[0] = note2(A, TQ, 244877500, 0, 12, blind(2, 0), 102);
    s.residuals[0] = order2(A, 12, UETH, false, 1000000, true, 245000000, true, 2, 1000000, blind(2, 2), 102);
    s.rolls[0] = true;
    // at-auction seller: 2 filled for 490 − 0.245
    s.fills[1] = note2(A, TQ, 489755000, 0, 13, blind(3, 0), 103);
    s.residuals[1] = note2(A, UETH, 0, 0, 13, blind(3, 1), 103);
    s
}

fn advance(s: Shard, prev: State) -> State {
    step(
        s.orders, s.grid_idx, [false; N], [false; N], prev, UETH, UNIT, TQ, 1, LO, HI, 1000000, 5, s.commitments, s.fills,
        s.residuals, s.rolls, true,
    )
}

fn prove(s: Shard, prev: State, state_in: Field, state_out: Field, last: bool, p_idx: u32, fee_note: Field) {
    main(
        s.orders, s.grid_idx, [false; N], [false; N], prev, p_idx, 777, UETH, UNIT, TQ, 1, REF, 500, 1000000, 5, 245000000,
        3000000, s.commitments, s.fills, s.residuals, s.rolls, FEE_OWNER, fee_note, true, state_in, state_out, last,
    );
}

fn fee_note() -> Field {
    note2(A, TQ, 735000, 0, FEE_OWNER, 777, FEE_LABEL)
}

#[test]
fn two_shards_clear_like_one_v1_auction() {
    let s0 = claims(GRID, 4);
    let s1 = advance(shard0(), s0);
    prove(shard0(), s0, 0, hash_state(s1), false, 0, 0);
    let s2 = advance(shard1(), s1);
    prove(shard1(), s1, hash_state(s1), hash_state(s2), true, 1, fee_note());
}

#[test(should_fail)]
fn a_shard_cannot_restart_from_the_claims() {
    // shard 1 opening the first shard's state instead of shard 0's output
    let s0 = claims(GRID, 4);
    let s2 = advance(shard1(), s0);
    prove(shard1(), s0, hash_state(s0), hash_state(s2), true, 1, fee_note());
}

#[test(should_fail)]
fn the_first_shard_starts_empty() {
    let mut s0 = claims(GRID, 4);
    s0.sums[5] = 2000000; // pre-credits the better sells
    let s1 = advance(shard0(), s0);
    prove(shard0(), s0, 0, hash_state(s1), false, 0, 0);
}

#[test(should_fail)]
fn a_call_cannot_end_before_its_sells_are_in() {
    let s0 = claims(GRID, 4);
    let s1 = advance(shard0(), s0);
    prove(shard0(), s0, 0, hash_state(s1), true, 1, fee_note());
}

#[test(should_fail)]
fn every_interior_grid_price_is_an_order() {
    // $250 named by no order: an extra candidate V1 does not have
    let s0 = claims([237500000, 245000000, 250000000, 255000000, 262500000], 5);
    let mut a = shard0();
    a.grid_idx[0] = 3;
    let s1 = advance(a, s0);
    prove(a, s0, 0, hash_state(s1), false, 0, 0);
    let mut b = shard1();
    b.grid_idx[0] = 1;
    let s2 = advance(b, s1);
    prove(b, s1, hash_state(s1), hash_state(s2), true, 1, fee_note());
}

#[test(should_fail)]
fn every_in_band_order_is_on_the_grid() {
    // the $245 sell left off the grid
    let s0 = claims([237500000, 255000000, 262500000, 0, 0], 3);
    let mut a = shard0();
    a.grid_idx[0] = 1;
    let s1 = advance(a, s0);
    prove(a, s0, 0, hash_state(s1), false, 0, 0);
    let mut b = shard1();
    for g in 0..3 {
        b.grid_idx[0] = g; // no entry is $245
        let s2 = advance(b, s1);
        prove(b, s1, hash_state(s1), hash_state(s2), true, 0, fee_note());
    }
}

#[test(should_fail)]
fn p_star_is_the_grid_price_it_names() {
    // p* = $245 named by grid entry 2 ($255); a wrong p* with consistent fills is in src/shielded/v2/clearing.check.ts
    let s0 = claims(GRID, 4);
    let s1 = advance(shard0(), s0);
    let s2 = advance(shard1(), s1);
    prove(shard1(), s1, hash_state(s1), hash_state(s2), true, 2, fee_note());
}

// SpotClearProofH: one 64-slot shard of a spot call on the HyperEVM pool whose remainder goes to HyperCore. Orders are
// order_validity_v2's (asset notes; a buy locks quote, a sell locks the asset), with a limit. The call trades at the
// pinned HyperCore spot reference:
//   eligible  a buy whose limit is at least ref · (1 + slip) and whose lock pays for its whole quantity at its limit; a
//             sell whose limit is at most ref · (1 − slip). (SpotLeg's order never fills beyond ref ± slip.)
//   sides     B and S are the call's eligible buy and sell totals; min(B, S) crosses inside the pool, the net went to
//             HyperCore through SpotLeg, which filled `filled_abs` of it at `avg_px`
//   prices    the light side settles at the reference; the heavy side at the blend (min(B,S) · ref + filled · avg) /
//             (min(B,S) + filled), rounded against it. So tokens are conserved exactly: the light side's quote or asset
//             meets the heavy side's crossed part at the reference, and the net trades with HyperCore at its fill.
//   fills     the light side in full, the heavy side pro rata (largest remainder, ties to the earliest slot)
//   outputs   a buy: the asset filled, and its lock less the cost (rounded up) back; a sell: the proceeds (rounded
//             down), and its unfilled asset back
// Shards chain like ticket_clear_v2. The last shard publishes the quote the buyers paid and the sellers received: the
// pool's quote and asset moves with SpotLeg follow from them and from the net.
use luminary::blind;
use luminary_v2::{KIND_ASSET, note2, order2};
use poseidon::poseidon2::Poseidon2;

global N: u32 = 64;
global SHARDS: u32 = 4;
global TAG_STATE: Field = 19;
global BPS: u128 = 10000;
global MICRO: u128 = 1000000;
global MAX_PRICE: u128 = 0x1000000000000; // 2^48 micro-USD

pub struct SOrder {
    owner: Field,
    salt: Field,
    label: Field,
    buy: bool,
    qty: u128,
    limit: u128,
    lock: u128,
}

pub struct State {
    shard: u32,
    claims: [u128; 2], // B, S
    cut_rem: [u128; 2],
    cut_idx: [u32; 2],
    sums: [u128; 6], // eligible buy, eligible sell, filled buy, filled sell, quote paid, quote received
}

pub fn hash_state(s: State) -> Field {
    Poseidon2::hash(
        [
            TAG_STATE, s.shard as Field, s.claims[0] as Field, s.claims[1] as Field, s.cut_rem[0] as Field, s.cut_rem[1] as Field,
            s.cut_idx[0] as Field, s.cut_idx[1] as Field, s.sums[0] as Field, s.sums[1] as Field, s.sums[2] as Field,
            s.sums[3] as Field, s.sums[4] as Field, s.sums[5] as Field,
        ],
        14,
    )
}

fn min(a: u128, b: u128) -> u128 {
    if a < b { a } else { b }
}

fn nonzero(x: u128) -> u128 {
    if x == 0 { 1 } else { x }
}

fn ceil_div(a: u128, b: u128) -> u128 {
    (a + b - 1) / b
}

fn ranks_above(rem_a: u128, a: u32, rem_b: u128, b: u32) -> bool {
    (rem_a > rem_b) | ((rem_a == rem_b) & (a < b))
}

fn allocate(qty: [u128; N], buy: [bool; N], totals: [u128; 2], targets: [u128; 2], bonus: [bool; N], cut_rem: [u128; 2], cut_idx: [u32; 2], base: u32) -> ([u128; N], [u128; 2]) {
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

fn main(
    orders: [SOrder; N],
    bonus: [bool; N],
    prev: State,
    asset: pub Field,
    unit: pub u128,
    quote_token: pub Field,
    quote_unit: pub u128,
    ref_px: pub u128,
    slip_bps: pub u128,
    net_buy: pub bool,
    net_abs: pub u128,
    filled_abs: pub u128,
    avg_px: pub u128,
    commitments: pub [Field; N],
    fills: pub [Field; N],
    residuals: pub [Field; N],
    state_in: pub Field,
    state_out: pub Field,
    last: pub bool,
    paid: pub u128, // last shard: quote the buyers paid; 0 before
    received: pub u128, // last shard: quote the sellers received; 0 before
) {
    assert((ref_px > 0) & (ref_px < MAX_PRICE) & (avg_px < MAX_PRICE) & (slip_bps < BPS));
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
    let (b, s) = (prev.claims[0], prev.claims[1]);
    let crossed = min(b, s);
    let denom = crossed + filled_abs;
    let blend = crossed * ref_px + filled_abs * avg_px;
    // the heavy side's price, rounded against it; the light side's is the reference
    let buy_px = if b > s { if denom == 0 { ref_px } else { ceil_div(blend, denom) } } else { ref_px };
    let sell_px = if s > b { if denom == 0 { ref_px } else { blend / denom } } else { ref_px };
    let targets = if b > s { [crossed + filled_abs, s] } else if s > b { [b, crossed + filled_abs] } else { [b, s] };
    let mut next = prev;

    let mut buy: [bool; N] = [false; N];
    let mut size: [u128; N] = [0; N];
    for i in 0..N {
        let o = orders[i];
        if commitments[i] != 0 {
            assert(commitments[i] == order2(KIND_ASSET, o.owner, asset, o.buy, o.qty, true, o.limit, false, 0, o.lock, o.salt, o.label));
            buy[i] = o.buy;
            let eligible = if o.buy {
                (o.limit * BPS >= ref_px * (BPS + slip_bps)) & (o.lock >= ceil_div(o.qty * o.limit, MICRO))
            } else {
                (o.limit * BPS <= ref_px * (BPS - slip_bps)) & (o.lock == o.qty)
            };
            if eligible {
                size[i] = o.qty;
                next.sums[if o.buy { 0 } else { 1 }] += o.qty;
            }
        }
    }
    let (filled, f) = allocate(size, buy, prev.claims, targets, bonus, prev.cut_rem, prev.cut_idx, base);
    next.sums[2] += f[0];
    next.sums[3] += f[1];

    for i in 0..N {
        let o = orders[i];
        let q = filled[i];
        if commitments[i] == 0 {
            assert((fills[i] == 0) & (residuals[i] == 0));
        } else if o.buy {
            let cost = ceil_div(q * buy_px, MICRO);
            next.sums[4] += cost;
            assert(fills[i] == note2(KIND_ASSET, asset, q * unit, 0, o.owner, blind(o.salt, 0), o.label));
            assert(residuals[i] == note2(KIND_ASSET, quote_token, (o.lock - cost) * quote_unit, 0, o.owner, blind(o.salt, 1), o.label));
        } else {
            let proceeds = q * sell_px / MICRO;
            next.sums[5] += proceeds;
            assert(fills[i] == note2(KIND_ASSET, quote_token, proceeds * quote_unit, 0, o.owner, blind(o.salt, 0), o.label));
            assert(residuals[i] == note2(KIND_ASSET, asset, (o.lock - q) * unit, 0, o.owner, blind(o.salt, 1), o.label));
        }
    }
    next.shard = prev.shard + 1;
    assert(hash_state(next) == state_out);
    if last {
        assert((next.sums[0] == b) & (next.sums[1] == s));
        assert((next.sums[2] == targets[0]) & (next.sums[3] == targets[1]));
        if b > s {
            assert(net_buy & (net_abs == b - s));
        } else {
            assert(!net_buy & (net_abs == s - b));
        }
        assert(filled_abs <= net_abs);
        assert((paid == next.sums[4]) & (received == next.sums[5]));
    } else {
        assert((paid == 0) & (received == 0));
    }
}

// --- tests: UBTC at a $60,000 reference, 0.3% slip. A buy of 1.0 (limit $60,500, lock $60,500), a sell of 0.4 (limit
// $59,800), a buy whose limit ($60,100) is inside the slip. B = 1.0, S = 0.4: net buy 0.6, SpotLeg filled 0.5 at $60,100.
global UBTC: Field = 0xc0b7;
global USDC: Field = 0x7e8;
global UNIT: u128 = 100; // 8-decimal token: 100 base units per micro-unit
global REF: u128 = 60000000000;
global MAX: u128 = 0xffffffffffffffffffffffffffffffff;
global EMPTY: SOrder = SOrder { owner: 0, salt: 0, label: 0, buy: false, qty: 0, limit: 0, lock: 0 };

struct Case {
    orders: [SOrder; N],
    commitments: [Field; N],
    fills: [Field; N],
    residuals: [Field; N],
}

fn commit(o: SOrder) -> Field {
    order2(KIND_ASSET, o.owner, UBTC, o.buy, o.qty, true, o.limit, false, 0, o.lock, o.salt, o.label)
}

fn case() -> (Case, u128, u128) {
    let mut c = Case { orders: [EMPTY; N], commitments: [0; N], fills: [0; N], residuals: [0; N] };
    c.orders[0] = SOrder { owner: 11, salt: 1011, label: 2011, buy: true, qty: 1000000, limit: 60500000000, lock: 60500000000 };
    c.orders[1] = SOrder { owner: 12, salt: 1012, label: 2012, buy: false, qty: 400000, limit: 59800000000, lock: 400000 };
    c.orders[2] = SOrder { owner: 13, salt: 1013, label: 2013, buy: true, qty: 100000, limit: 60100000000, lock: 6010000000 };
    for i in 0..3 {
        c.commitments[i] = commit(c.orders[i]);
    }
    // buyers (heavy): (0.4 · 60,000 + 0.5 · 60,100) / 0.9 = $60,055.56 (rounded up); the buy fills 0.9
    let buy_px = ceil_div(400000 * REF + 500000 * 60100000000, 900000);
    let cost = ceil_div(900000 * buy_px, MICRO);
    c.fills[0] = note2(KIND_ASSET, UBTC, 900000 * UNIT, 0, 11, blind(1011, 0), 2011);
    c.residuals[0] = note2(KIND_ASSET, USDC, 60500000000 - cost, 0, 11, blind(1011, 1), 2011);
    // the seller (light): 0.4 at the reference
    c.fills[1] = note2(KIND_ASSET, USDC, 24000000000, 0, 12, blind(1012, 0), 2012);
    c.residuals[1] = note2(KIND_ASSET, UBTC, 0, 0, 12, blind(1012, 1), 2012);
    // the ineligible buy: nothing filled, its lock back
    c.fills[2] = note2(KIND_ASSET, UBTC, 0, 0, 13, blind(1013, 0), 2013);
    c.residuals[2] = note2(KIND_ASSET, USDC, 6010000000, 0, 13, blind(1013, 1), 2013);
    (c, cost, 24000000000)
}

fn run(c: Case, net_buy: bool, net_abs: u128, filled: u128, paid: u128, received: u128) {
    let prev = State { shard: 0, claims: [1000000, 400000], cut_rem: [MAX, MAX], cut_idx: [0, 0], sums: [0; 6] };
    let next = State { shard: 1, claims: prev.claims, cut_rem: prev.cut_rem, cut_idx: prev.cut_idx, sums: [1000000, 400000, 900000, 400000, paid, received] };
    main(
        c.orders, [false; N], prev, UBTC, UNIT, USDC, 1, REF, 30, net_buy, net_abs, filled, 60100000000, c.commitments, c.fills,
        c.residuals, 0, hash_state(next), true, paid, received,
    );
}

#[test]
fn the_light_side_at_the_reference_the_heavy_side_blended() {
    let (c, paid, received) = case();
    run(c, true, 600000, 500000, paid, received);
    // conservation: buyers pay what the seller gets at the reference plus what HyperCore was paid, and a little dust
    assert(paid >= received + 500000 * 60100000000 / MICRO);
    assert(paid - received - 500000 * 60100000000 / MICRO < 2);
}

#[test(should_fail)]
fn the_seller_cannot_get_the_blended_price() {
    let (mut c, paid, _) = case();
    let blended = 400000 * ceil_div(400000 * REF + 500000 * 60100000000, 900000) / MICRO;
    c.fills[1] = note2(KIND_ASSET, USDC, blended, 0, 12, blind(1012, 0), 2012);
    run(c, true, 600000, 500000, paid, blended);
}

#[test(should_fail)]
fn the_net_is_what_spotleg_was_asked_for() {
    let (c, paid, received) = case();
    run(c, true, 500000, 500000, paid, received);
}

#[test(should_fail)]
fn the_cash_is_the_calls() {
    let (c, paid, received) = case();
    run(c, true, 600000, 500000, paid - 1, received);
}

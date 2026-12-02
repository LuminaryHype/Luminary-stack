// TierClaimProof: a LUMI staker claims its tier's perk for an epoch, privately. It proves its tier leaf (its tier key,
// tier ≥ `min_tier`, the epoch) is in LumiStaking's root for that epoch, and the perk becomes a note owned by the same
// shielded secret: nobody learns which staker, address or leaf claimed. One claim per secret per epoch (nullifier). The
// perk note carries the fee label (luminary::FEE_LABEL), like settlement fee notes: it descends from no deposit.
use luminary::{DEPTH, FEE_LABEL, owner_pub, root_from_path};
use luminary_v2::{KIND_ASSET, note2};
use luminary_v2::tier::{perk_nullifier, tier_key, tier_leaf};

global TIERS: u32 = 5; // 0..4

fn main(
    secret: Field,
    tier: u32,
    leaf_index: u32,
    path: [Field; DEPTH],
    out_blinding: Field,
    root: pub Field,
    epoch: pub Field,
    min_tier: pub u32,
    nullifier: pub Field,
    perk: pub Field,
    quote_token: pub Field,
    quote_unit: pub u128,
    amount: pub u128, // quote micro-units the perk of `min_tier` pays
) {
    assert((tier < TIERS) & (min_tier > 0) & (tier >= min_tier));
    assert(root_from_path(tier_leaf(tier_key(secret), tier, epoch), leaf_index, path) == root);
    assert(nullifier == perk_nullifier(secret, epoch));
    assert(perk == note2(KIND_ASSET, quote_token, amount * quote_unit, 0, owner_pub(secret), out_blinding, FEE_LABEL));
}

fn tree(leaf: Field) -> (Field, [Field; DEPTH]) {
    let z = luminary::zeros();
    let (root, _) = luminary::append(z[DEPTH], 0, [0; DEPTH], [leaf], 1);
    let mut path = [0; DEPTH];
    for i in 0..DEPTH {
        path[i] = z[i];
    }
    (root, path)
}

fn claim(secret: Field, tier: u32, epoch: Field, min_tier: u32, claim_epoch: Field, owner_secret: Field) {
    let (root, path) = tree(tier_leaf(tier_key(secret), tier, epoch));
    main(
        secret, tier, 0, path, 9, root, claim_epoch, min_tier, perk_nullifier(secret, claim_epoch),
        note2(KIND_ASSET, 0x7e8, 5000000, 0, owner_pub(owner_secret), 9, FEE_LABEL), 0x7e8, 1, 5000000,
    );
}

#[test]
fn a_tier_3_staker_claims_the_tier_2_perk() {
    claim(42, 3, 10, 2, 10, 42);
}

#[test(should_fail)]
fn a_lower_tier_cannot_claim() {
    claim(42, 1, 10, 2, 10, 42);
}

#[test(should_fail)]
fn the_leaf_is_for_its_own_epoch() {
    claim(42, 3, 10, 2, 11, 42);
}

#[test(should_fail)]
fn the_perk_goes_to_the_stakers_own_account() {
    claim(42, 3, 10, 2, 10, 43);
}

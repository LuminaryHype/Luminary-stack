// LUMI staking tiers, proven privately. A staker registers a tier key derived from its shielded secret (never its owner
// key or address); each epoch LumiStaking's root commits every (tier key, tier) leaf; a holder proves its tier from the
// root without saying which leaf is its own.
use poseidon::poseidon2::Poseidon2;

global TAG_TIER_KEY: Field = 22;
global TAG_TIER_LEAF: Field = 23;
global TAG_PERK: Field = 24;

pub fn tier_key(secret: Field) -> Field {
    Poseidon2::hash([TAG_TIER_KEY, secret], 2)
}

pub fn tier_leaf(key: Field, tier: u32, epoch: Field) -> Field {
    Poseidon2::hash([TAG_TIER_LEAF, key, tier as Field, epoch], 4)
}

/// One perk claim per secret per epoch.
pub fn perk_nullifier(secret: Field, epoch: Field) -> Field {
    Poseidon2::hash([TAG_PERK, secret, epoch], 3)
}

#[test]
fn keys_and_leaves_differ_by_tier_and_epoch() {
    assert(tier_key(7) != crate::note2(0, 0, 0, 0, 7, 0, 0));
    assert(tier_leaf(tier_key(7), 2, 10) != tier_leaf(tier_key(7), 3, 10));
    assert(tier_leaf(tier_key(7), 2, 10) != tier_leaf(tier_key(7), 2, 11));
    assert(perk_nullifier(7, 10) != perk_nullifier(7, 11));
}

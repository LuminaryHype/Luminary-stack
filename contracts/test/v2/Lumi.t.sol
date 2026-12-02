// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IPrintRegistry, IProofVerifier} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {LumiStaking} from "../../src/v2/LumiStaking.sol";
import {BurnRouter, FeeSplitter, FundingRebate, IReserve, IStakes, ISwapRouter, ListingGov, OperatorBonds} from "../../src/v2/LumiToken.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {Reserve} from "../../src/v2/Reserve.sol";
import {TierPerks} from "../../src/v2/TierPerks.sol";
import {HonkVerifier as TierClaimHonk} from "../../src/v2/verifiers/TierClaimVerifier.sol";
import {Recorder, Token} from "./PoolV2.t.sol";

/// A constant-product LUMI pool behind a UniswapV2-shaped router (no fee), for BurnRouter.
contract MockRouter is ISwapRouter {
    Token public immutable a;
    Token public immutable b;

    constructor(Token a_, Token b_) {
        a = a_;
        b = b_;
    }

    function _out(uint256 amountIn) internal view returns (uint256) {
        uint256 ra = a.balanceOf(address(this));
        uint256 rb = b.balanceOf(address(this));
        return (amountIn * rb) / (ra + amountIn);
    }

    function getAmountsOut(uint256 amountIn, address[] calldata) external view returns (uint256[] memory r) {
        r = new uint256[](2);
        r[0] = amountIn;
        r[1] = _out(amountIn);
    }

    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata, address to, uint256)
        external
        returns (uint256[] memory r)
    {
        uint256 out = _out(amountIn);
        require(out >= amountOutMin, "slippage");
        a.transferFrom(msg.sender, address(this), amountIn);
        b.transfer(to, out);
        r = new uint256[](2);
        r[0] = amountIn;
        r[1] = out;
    }
}

contract LumiTest is Test {
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address constant USDC = address(0x7e8);
    address constant ALICE = address(0xa1);
    address constant BOB = address(0xb0);
    address constant RELAYER = address(0x5e1a);
    address constant GUARDIAN = address(0x6a2d);

    Token lumi;
    LumiStaking staking;

    function setUp() public {
        vm.warp(2930 * 7 days + 1 hours); // inside epoch 2,930 (tier.fixture.ts)
        lumi = new Token();
        staking = new LumiStaking(address(this), address(lumi), [uint128(1_000e6), 10_000e6, 50_000e6, 250_000e6]);
        staking.setRoles(GUARDIAN, RELAYER);
        lumi.mint(ALICE, 1_000_000e6);
        lumi.mint(BOB, 1_000_000e6);
        vm.prank(ALICE);
        lumi.approve(address(staking), type(uint256).max);
        vm.prank(BOB);
        lumi.approve(address(staking), type(uint256).max);
    }

    // --- staking -------------------------------------------------------------

    function test_tiers_follow_the_locked_stake_and_end_with_the_lock() public {
        vm.prank(ALICE);
        vm.expectRevert(LumiStaking.BadLock.selector);
        staking.stake(10_000e6, uint64(block.timestamp + 1 days));
        vm.prank(ALICE);
        staking.stake(10_000e6, uint64(block.timestamp + 30 days));
        assertEq(staking.tierOf(ALICE), 2);
        vm.prank(ALICE);
        staking.stake(40_000e6, 0); // more, same lock
        assertEq(staking.tierOf(ALICE), 3);
        vm.prank(ALICE);
        vm.expectRevert(LumiStaking.Locked.selector);
        staking.unstake(1);
        vm.warp(block.timestamp + 30 days);
        assertEq(staking.tierOf(ALICE), 0, "an expired lock earns no tier");
        vm.prank(ALICE);
        staking.unstake(50_000e6);
        assertEq(lumi.balanceOf(ALICE), 1_000_000e6);
    }

    function test_a_tier_key_belongs_to_one_account() public {
        vm.prank(ALICE);
        staking.setTierKey(bytes32(uint256(7)));
        vm.prank(BOB);
        vm.expectRevert(LumiStaking.KeyTaken.selector);
        staking.setTierKey(bytes32(uint256(7)));
        vm.prank(ALICE);
        staking.setTierKey(bytes32(uint256(8))); // frees 7
        vm.prank(BOB);
        staking.setTierKey(bytes32(uint256(7)));
        vm.expectRevert(LumiStaking.BadKey.selector);
        staking.setTierKey(bytes32(type(uint256).max));
    }

    function test_a_root_is_usable_only_after_its_challenge_and_can_be_rejected() public {
        uint256 e = staking.epochNow();
        vm.expectRevert(LumiStaking.NotRelayer.selector);
        staking.postRoot(e, bytes32(uint256(5)), 3);
        vm.prank(RELAYER);
        vm.expectRevert(LumiStaking.BadEpoch.selector);
        staking.postRoot(e - 1, bytes32(uint256(5)), 3);
        vm.prank(RELAYER);
        staking.postRoot(e, bytes32(uint256(5)), 3);
        assertEq(staking.rootOf(e), 0, "not before the challenge window");
        vm.prank(GUARDIAN);
        staking.rejectRoot(e);
        vm.prank(RELAYER);
        staking.postRoot(e, bytes32(uint256(6)), 3);
        vm.warp(block.timestamp + 6 hours);
        assertEq(staking.rootOf(e), bytes32(uint256(6)));
        vm.prank(GUARDIAN);
        vm.expectRevert(LumiStaking.BadEpoch.selector);
        staking.rejectRoot(e); // too late
    }

    // --- tier perks (real TierClaimProof) --------------------------------------

    function _perks(IProofVerifier v) internal returns (PoolV2 pool, TierPerks perks) {
        MarketRegistry registry = new MarketRegistry(address(this), address(this));
        deployCodeTo("PoolV2.t.sol:Token", "", USDC);
        Recorder any = new Recorder();
        pool = new PoolV2(address(this), PoolV2.Verifiers(any, any, any, any, any, any), registry, IPrintRegistry(address(new PrintRegistry())));
        pool.setQuote(USDC, address(0xfeed), 1, 1 hours);
        perks = new TierPerks(address(this), pool, staking, v, USDC);
        pool.setModule(address(perks), true);
        perks.setPerk([uint128(1e6), 5e6, 20e6, 50e6]);
    }

    function test_a_staker_claims_its_tier_perk_privately_with_a_real_proof() public {
        string memory fx;
        try vm.readFile("test/v2/fixtures/tier.json") returns (string memory s) {
            fx = s;
        } catch {}
        if (bytes(fx).length == 0) vm.skip(true);
        (PoolV2 pool, TierPerks perks) = _perks(IProofVerifier(address(new TierClaimHonk())));
        uint256 epoch = vm.parseJsonUint(fx, ".epoch");
        assertEq(staking.epochNow(), epoch);
        bytes32 nullifier = vm.parseJsonBytes32(fx, ".nullifier");
        bytes32 perkNote = vm.parseJsonBytes32(fx, ".perk");
        bytes memory proof = vm.readFileBinary("test/v2/fixtures/tier/proof");

        vm.expectRevert(TierPerks.NoRoot.selector);
        perks.claim(epoch, 2, nullifier, perkNote, proof);
        vm.prank(RELAYER);
        staking.postRoot(epoch, vm.parseJsonBytes32(fx, ".root"), 3);
        vm.warp(block.timestamp + 6 hours);
        vm.expectRevert(TierPerks.BudgetShort.selector);
        perks.claim(epoch, 2, nullifier, perkNote, proof);
        Token(USDC).mint(address(perks), 100e6);
        vm.expectRevert(); // the proof is for the tier-2 perk: the verifier refuses it at tier 3
        perks.claim(epoch, 3, nullifier, perkNote, proof);
        uint256 before = pool.commitmentCount();
        perks.claim(epoch, 2, nullifier, perkNote, proof);
        assertEq(Token(USDC).balanceOf(address(pool)), 5e6, "the perk's quote moved into the pool");
        assertEq(pool.commitmentCount(), before + 1);
        vm.expectRevert();
        perks.claim(epoch, 2, nullifier, perkNote, proof); // once per epoch
    }

    // --- bonds ---------------------------------------------------------------

    function test_a_slash_waits_its_challenge_and_burns_from_bond_and_unbonding() public {
        OperatorBonds bonds = new OperatorBonds(address(this), address(lumi));
        vm.startPrank(ALICE);
        lumi.approve(address(bonds), type(uint256).max);
        bonds.bond(100e6);
        bonds.requestUnbond(70e6); // trying to leave before a slash
        vm.stopPrank();
        uint256 id = bonds.proposeSlash(ALICE, 80e6, keccak256("false attestation, lane 12"));
        vm.expectRevert(OperatorBonds.TooEarly.selector);
        bonds.executeSlash(id);
        vm.prank(ALICE);
        vm.expectRevert(OperatorBonds.TooEarly.selector);
        bonds.withdraw();
        vm.warp(block.timestamp + 48 hours);
        vm.prank(ALICE);
        vm.expectRevert(OperatorBonds.NotOwner.selector);
        bonds.executeSlash(id);
        bonds.executeSlash(id);
        assertEq(lumi.balanceOf(DEAD), 80e6, "burned");
        assertEq(bonds.bondOf(ALICE), 20e6, "30 bonded taken, then 50 of the 70 unbonding");
        vm.expectRevert(OperatorBonds.BadSlash.selector);
        bonds.executeSlash(id);
        vm.warp(block.timestamp + 14 days);
        vm.prank(ALICE);
        bonds.withdraw();
        assertEq(lumi.balanceOf(ALICE), 1_000_000e6 - 80e6);
    }

    function test_a_cancelled_slash_never_executes() public {
        OperatorBonds bonds = new OperatorBonds(address(this), address(lumi));
        vm.startPrank(ALICE);
        lumi.approve(address(bonds), type(uint256).max);
        bonds.bond(100e6);
        vm.stopPrank();
        uint256 id = bonds.proposeSlash(ALICE, 10e6, keccak256("e"));
        bonds.cancelSlash(id);
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(OperatorBonds.BadSlash.selector);
        bonds.executeSlash(id);
        assertEq(bonds.bondOf(ALICE), 100e6);
    }

    // --- fees and burns ------------------------------------------------------

    function test_the_split_is_80_10_5_5() public {
        FeeSplitter split = new FeeSplitter(address(0x1), address(0x2), address(0x3), address(0x4));
        Token usdc = new Token();
        usdc.mint(address(split), 1_000_001);
        split.distribute(address(usdc));
        assertEq(usdc.balanceOf(address(0x2)), 100_000);
        assertEq(usdc.balanceOf(address(0x3)), 50_000);
        assertEq(usdc.balanceOf(address(0x4)), 50_000);
        assertEq(usdc.balanceOf(address(0x1)), 800_001, "the Reserve and operations take the rounding dust");
    }

    function test_burn_router_buys_within_its_impact_cap_and_burns() public {
        BurnRouter burner = new BurnRouter(address(this), address(lumi));
        Token usdc = new Token();
        MockRouter router = new MockRouter(usdc, lumi);
        usdc.mint(address(router), 100_000e6); // $100k against 1M LUMI
        lumi.mint(address(router), 1_000_000e6);
        burner.setRouter(router);
        vm.expectRevert(BurnRouter.AlreadySet.selector);
        burner.setRouter(router);

        usdc.mint(address(burner), 10_000e6);
        vm.expectRevert(); // $10k into a $100k pool moves the price ~9%: over the 2% cap
        burner.buyAndBurn(address(usdc), 10_000e6);
        burner.buyAndBurn(address(usdc), 1_000e6); // ~1%
        assertGt(lumi.balanceOf(DEAD), 9_800e6, "about 9,900 LUMI bought and burned");
        assertEq(lumi.balanceOf(address(burner)), 0);

        lumi.mint(address(burner), 5e6); // LUMI paid as fees
        uint256 dead = lumi.balanceOf(DEAD);
        burner.burn();
        assertEq(lumi.balanceOf(DEAD), dead + 5e6);
    }

    function test_funding_rebate_stays_inside_its_epoch_budget() public {
        Token usdc = new Token();
        Reserve reserve = new Reserve(address(this), address(usdc));
        FundingRebate rebate = new FundingRebate(address(this), address(usdc), IReserve(address(reserve)));
        rebate.set(address(this), 100e6);
        usdc.mint(address(rebate), 500e6);
        rebate.pay(2, 60e6, "square funding, stakers");
        vm.expectRevert(FundingRebate.OverBudget.selector);
        rebate.pay(2, 41e6, "");
        assertEq(reserve.balanceOf(2), 60e6);
        vm.warp(block.timestamp + 7 days);
        rebate.pay(2, 100e6, "next epoch");
        assertEq(reserve.balanceOf(2), 160e6);
    }

    // --- listing votes -------------------------------------------------------

    function test_a_proposal_burns_its_cost_and_locked_stakers_signal_once() public {
        ListingGov gov = new ListingGov(address(lumi), IStakes(address(staking)));
        vm.prank(BOB);
        staking.stake(20_000e6, uint64(block.timestamp + 7 days)); // its lock ends before the vote will
        vm.warp(block.timestamp + 1 days);
        lumi.mint(ALICE, 10_000e18);
        vm.startPrank(ALICE);
        lumi.approve(address(gov), type(uint256).max);
        uint256 id = gov.propose(keccak256("SOL perp, 3x, band 1%"), "ipfs://spec");
        vm.stopPrank();
        assertEq(lumi.balanceOf(DEAD), 10_000e18);

        vm.prank(address(0xc0));
        vm.expectRevert(ListingGov.NoStake.selector);
        gov.vote(id);
        vm.prank(BOB);
        vm.expectRevert(ListingGov.NoStake.selector);
        gov.vote(id);
        vm.prank(BOB);
        staking.stake(0, uint64(block.timestamp + 30 days));
        vm.prank(BOB);
        gov.vote(id);
        vm.prank(BOB);
        vm.expectRevert(ListingGov.AlreadyVoted.selector);
        gov.vote(id);
        assertEq(gov.proposals(id).support, 20_000e6);
        vm.warp(block.timestamp + 7 days);
        vm.prank(ALICE);
        vm.expectRevert(ListingGov.Closed.selector);
        gov.vote(id);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IProofVerifier} from "../Interfaces.sol";
import {LumiStaking} from "./LumiStaking.sol";
import {PoolV2} from "./PoolV2.sol";

/// @title TierPerks (Luminary V2, Elysium pool module)
/// @notice A staker's tier perk, claimed privately once per epoch (TierClaimProof): the proof shows a tier at least
/// `minTier` in LumiStaking's root for the epoch, and the perk becomes a note in the pool owned by the same shielded
/// secret. Paid from this contract's budget (the staking perks share of FeeSplitter): the quote moves into the pool with
/// the note.
contract TierPerks {
    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    PoolV2 public immutable pool;
    LumiStaking public immutable staking;
    IProofVerifier public immutable verifier;
    address public immutable quote;
    uint256 public immutable quoteUnit;
    address public owner;
    address public pendingOwner;
    uint128[4] public perk; // quote micro-units per epoch for tiers 1..4

    event Claimed(uint256 indexed epoch, uint8 minTier, bytes32 nullifier, bytes32 perkNote, uint256 amount);
    event PerkSet(uint128[4] perk);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error ZeroAddress();
    error NoRoot();
    error BadTier();
    error BudgetShort();
    error InvalidProof();
    error NotInField();
    error TransferFailed();

    constructor(address owner_, PoolV2 pool_, LumiStaking staking_, IProofVerifier verifier_, address quote_) {
        if (owner_ == address(0) || address(pool_) == address(0) || address(staking_) == address(0) || address(verifier_) == address(0)) revert ZeroAddress();
        (, uint88 unit,) = pool_.quotes(quote_);
        if (unit == 0) revert ZeroAddress();
        owner = owner_;
        pool = pool_;
        staking = staking_;
        verifier = verifier_;
        quote = quote_;
        quoteUnit = unit;
        emit OwnershipTransferred(address(0), owner_);
    }

    /// @notice Claim the perk of `minTier` for `epoch` (a past or the current one, once its root is final).
    function claim(uint256 epoch, uint8 minTier, bytes32 nullifier, bytes32 perkNote, bytes calldata proof) external {
        if (minTier == 0 || minTier > 4) revert BadTier();
        bytes32 root = staking.rootOf(epoch);
        if (root == 0) revert NoRoot();
        uint256 amount = perk[minTier - 1];
        if (amount == 0) revert BadTier();
        bytes32[] memory inputs = new bytes32[](8);
        inputs[0] = root;
        inputs[1] = bytes32(epoch);
        inputs[2] = bytes32(uint256(minTier));
        inputs[3] = nullifier;
        inputs[4] = perkNote;
        inputs[5] = bytes32(uint256(uint160(quote)));
        inputs[6] = bytes32(quoteUnit);
        inputs[7] = bytes32(amount);
        for (uint256 i; i < inputs.length; i++) {
            if (uint256(inputs[i]) >= FIELD) revert NotInField();
        }
        if (!verifier.verify(proof, inputs)) revert InvalidProof();
        pool.spendFor(nullifier); // once per secret per epoch (the perk nullifier has its own domain tag)
        uint256 paid = amount * quoteUnit;
        if (_balance() < paid) revert BudgetShort();
        _transfer(address(pool), paid);
        pool.queueFor(perkNote);
        emit Claimed(epoch, minTier, nullifier, perkNote, amount);
    }

    function setPerk(uint128[4] calldata perk_) external {
        if (msg.sender != owner) revert NotOwner();
        perk = perk_;
        emit PerkSet(perk_);
    }

    function transferOwnership(address newOwner) external {
        if (msg.sender != owner) revert NotOwner();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    function _balance() private view returns (uint256) {
        (bool ok, bytes memory ret) = quote.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }

    function _transfer(address to, uint256 amount) private {
        (bool ok, bytes memory ret) = quote.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}

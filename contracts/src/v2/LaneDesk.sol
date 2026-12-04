// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IProofVerifier, IScreeningGate} from "../Interfaces.sol";
import {PoolV2} from "./PoolV2.sol";

/// @title LaneDesk (Luminary V2, both chains, same bytecode)
/// @notice Moves value between the Elysium and HyperEVM pools without the slow canonical bridge. Each side holds
/// inventory the treasury pre-positions; the attesters (one operator key now, t-of-n later with no redeploy) vouch for
/// lane-outs.
///   laneOut  — on the source side: a TransactProofV2 spends the user's notes, its `context` bound to this lane's
///              destination (chain, desk, asset, kind, exit address, lane id), so the proof can neither be redirected nor
///              used in the pool. The released value joins this desk's inventory; the change stays a note.
///   attest   — on the destination side: `threshold` attesters sign the lane; the asset's inflow this epoch must stay
///              within its cap (it bounds what a compromised key set can mint). Each lane once.
///   complete — on the destination side, anyone (a relayer): a DepositProofV2 for the exit address turns the attested
///              lane into a note paid from this desk's inventory (PoolV2.depositFor), labelled for the exit address:
///              screening applies to it there and a ragequit pays it. The exit address signs the note's commitment for
///              this lane (`exitDigest`): a deposit proof can name any owner, so without that signature anyone who saw
///              the attested lane could complete it into a note of their own.
///   refund   — on the source side: for a lane the attesters cancelled (never attested), the exit address gets it back
///              as a note here, the same way, with the same signature.
/// Amounts, assets and exit addresses are public (they size the caps); the notes spent and created are not.
contract LaneDesk {
    struct Out {
        bytes32 root;
        bytes32 aspRoot;
        bytes32[2] nullifiers;
        bytes32[2] outputs; // change notes (the transact circuit's two outputs)
        uint8 kind;
        address asset; // here
        uint256 amount;
        uint256 destChain;
        address destDesk;
        address destAsset;
        address exit; // who the value belongs to over there
    }

    /// What the attesters sign: a lane-out on the source side.
    struct Lane {
        uint256 srcChain;
        address srcDesk;
        address srcAsset;
        uint256 id;
        uint256 destChain;
        address destDesk;
        address destAsset;
        uint8 kind;
        uint256 amount;
        address exit;
    }

    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 public constant EPOCH = 1 days;
    bytes32 internal constant LANE = keccak256("luminary.lane");
    bytes32 internal constant CANCEL = keccak256("luminary.lane.cancel");
    bytes32 internal constant COMPLETE = keccak256("luminary.lane.complete");

    PoolV2 public immutable pool;
    IProofVerifier public immutable transactVerifier;

    address public owner;
    address public pendingOwner;
    mapping(address => bool) public isAttester;
    uint256 public attesterCount;
    uint256 public threshold;
    mapping(address asset => uint256) public epochCap; // inflow per epoch; 0 = closed
    mapping(address asset => mapping(uint256 epoch => uint256)) public inflow;

    uint256 public laneCount; // lanes out of this side
    mapping(uint256 id => bytes32) public outs; // lane id => hash of the Lane it sent; 0 once refunded
    mapping(bytes32 lane => uint8) public status; // destination: 1 = attested, 2 = completed; source: 3 = cancelled

    event LaneOut(uint256 indexed id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit, bytes32 lane);
    event LaneAttested(bytes32 indexed lane, uint256 srcChain, address srcDesk, uint256 id, address destAsset, uint256 amount, address exit);
    event LaneCompleted(bytes32 indexed lane, bytes32 commitment);
    event LaneRefunded(uint256 indexed id, bytes32 commitment);
    event AttesterSet(address indexed attester, bool allowed, uint256 threshold);
    event EpochCapSet(address indexed asset, uint256 cap);
    event Rebalanced(address indexed token, address to, uint256 amount);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error ZeroAddress();
    error BadLane();
    error BadKind();
    error UnknownRoot();
    error UnknownAssociationRoot();
    error AssociationRequired();
    error InvalidProof();
    error NotInField();
    error BadSignatures();
    error OverCap();
    error AlreadyDone();
    error NotAttested();
    error TransferFailed();

    constructor(address owner_, PoolV2 pool_) {
        if (owner_ == address(0) || address(pool_) == address(0)) revert ZeroAddress();
        owner = owner_;
        pool = pool_;
        transactVerifier = pool_.transactVerifier();
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    // --- source side ---------------------------------------------------------

    /// The transact context that binds a lane-out proof to its destination: no other lane, desk or pool accepts it.
    function laneContext(uint256 id, uint256 destChain, address destDesk, address destAsset, uint8 kind, address exit) public view returns (bytes32) {
        return bytes32(uint256(keccak256(abi.encode(LANE, block.chainid, address(this), id, destChain, destDesk, destAsset, kind, exit))) % FIELD);
    }

    function laneOut(Out calldata o, bytes calldata proof) external returns (uint256 id) {
        if (o.kind > 1) revert BadKind(); // asset or margin
        if (o.amount == 0 || o.amount > type(uint128).max || o.exit == address(0) || o.destDesk == address(0)) revert BadLane();
        if (o.asset == address(0) || o.destAsset == address(0)) revert BadLane(); // tokens only: the desk holds no native coin
        if (!pool.knownRoot(o.root)) revert UnknownRoot();
        _checkAssociation(o.aspRoot);
        id = laneCount++;
        bytes32[] memory inputs = new bytes32[](12);
        inputs[0] = o.root;
        inputs[1] = o.aspRoot;
        inputs[2] = o.nullifiers[0];
        inputs[3] = o.nullifiers[1];
        inputs[4] = o.outputs[0];
        inputs[5] = o.outputs[1];
        inputs[6] = bytes32(uint256(o.kind));
        inputs[7] = bytes32(uint256(uint160(o.asset)));
        inputs[8] = bytes32(o.amount);
        inputs[9] = 0; // no relayer fee
        inputs[10] = laneContext(id, o.destChain, o.destDesk, o.destAsset, o.kind, o.exit);
        inputs[11] = 0; // the label stays private
        _verify(proof, inputs);
        if (o.nullifiers[0] == o.nullifiers[1]) revert BadLane();
        pool.spendFor(o.nullifiers[0]);
        pool.spendFor(o.nullifiers[1]);
        pool.queueFor(o.outputs[0]);
        pool.queueFor(o.outputs[1]);
        pool.moduleWithdraw(o.asset, address(this), o.amount);
        Lane memory l = Lane(block.chainid, address(this), o.asset, id, o.destChain, o.destDesk, o.destAsset, o.kind, o.amount, o.exit);
        bytes32 h = laneHash(l);
        outs[id] = h;
        emit LaneOut(id, o.destChain, o.destDesk, o.destAsset, o.kind, o.amount, o.exit, h);
    }

    /// @notice A lane the attesters cancelled (it will never be attested over there) comes back to its exit address as a
    /// note here (DepositProofV2 for `exit`), paid from this desk's inventory.
    function refund(Lane calldata l, bytes32 commitment, bytes calldata depositProof, bytes[] calldata sigs, bytes calldata exitSig)
        external
    {
        if (l.srcChain != block.chainid || l.srcDesk != address(this) || outs[l.id] != laneHash(l)) revert BadLane();
        _checkSignatures(keccak256(abi.encode(CANCEL, laneHash(l))), sigs);
        _checkExit(l.exit, laneHash(l), commitment, exitSig);
        outs[l.id] = 0;
        status[laneHash(l)] = 3;
        _depositFor(l.exit, l.kind, l.srcAsset, l.amount, commitment, depositProof);
        emit LaneRefunded(l.id, commitment);
    }

    // --- destination side ----------------------------------------------------

    function laneHash(Lane memory l) public pure returns (bytes32) {
        return keccak256(abi.encode(LANE, l));
    }

    /// @notice `threshold` attesters vouch for lane `l`, sent to this desk. Within the asset's epoch cap; once.
    function attest(Lane calldata l, bytes[] calldata sigs) external {
        if (l.destChain != block.chainid || l.destDesk != address(this)) revert BadLane();
        bytes32 h = laneHash(l);
        if (status[h] != 0) revert AlreadyDone();
        _checkSignatures(h, sigs);
        uint256 epoch = block.timestamp / EPOCH;
        uint256 next = inflow[l.destAsset][epoch] + l.amount;
        if (next > epochCap[l.destAsset]) revert OverCap();
        inflow[l.destAsset][epoch] = next;
        status[h] = 1;
        emit LaneAttested(h, l.srcChain, l.srcDesk, l.id, l.destAsset, l.amount, l.exit);
    }

    /// @notice Anyone: turn attested lane `l` into the exit address's note `commitment` (DepositProofV2 for `exit`).
    function complete(Lane calldata l, bytes32 commitment, bytes calldata depositProof, bytes calldata exitSig) external {
        bytes32 h = laneHash(l);
        if (status[h] != 1) revert NotAttested();
        _checkExit(l.exit, h, commitment, exitSig);
        status[h] = 2;
        _depositFor(l.exit, l.kind, l.destAsset, l.amount, commitment, depositProof);
        emit LaneCompleted(h, commitment);
    }

    // --- owner ---------------------------------------------------------------

    /// Add or remove an attester, and set how many must sign (at least one, at most the set).
    function setAttester(address attester, bool allowed, uint256 threshold_) external onlyOwner {
        if (attester == address(0)) revert ZeroAddress();
        if (isAttester[attester] != allowed) {
            isAttester[attester] = allowed;
            allowed ? attesterCount++ : attesterCount--;
        }
        if (threshold_ == 0 || threshold_ > attesterCount) revert BadSignatures();
        threshold = threshold_;
        emit AttesterSet(attester, allowed, threshold_);
    }

    function setEpochCap(address asset, uint256 cap) external onlyOwner {
        epochCap[asset] = cap;
        emit EpochCapSet(asset, cap);
    }

    /// Move inventory between the two sides (through a fast bridge, in bulk). Public, behind the owner's timelock.
    function rebalance(address token, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        _transfer(token, to, amount);
        emit Rebalanced(token, to, amount);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // --- internals -----------------------------------------------------------

    /// Signatures over `digest` (EIP-191), from distinct attesters in ascending address order, at least `threshold`.
    function _checkSignatures(bytes32 digest, bytes[] calldata sigs) private view {
        if (threshold == 0 || sigs.length < threshold) revert BadSignatures();
        bytes32 signed = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        address last;
        for (uint256 i; i < sigs.length; i++) {
            address a = _recover(signed, sigs[i]);
            if (a <= last || !isAttester[a]) revert BadSignatures();
            last = a;
        }
    }

    /// What the exit address signs (EIP-191) to have lane `lane` paid into note `commitment` on this desk's pool.
    function exitDigest(bytes32 lane, bytes32 commitment) public view returns (bytes32) {
        return keccak256(abi.encode(COMPLETE, block.chainid, address(this), lane, commitment));
    }

    function _checkExit(address exit, bytes32 lane, bytes32 commitment, bytes calldata sig) private view {
        bytes32 signed = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", exitDigest(lane, commitment)));
        if (_recover(signed, sig) != exit) revert BadSignatures();
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address a) {
        if (sig.length != 65) revert BadSignatures();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        // the lower half of s only: no malleable twin of a signature
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) revert BadSignatures();
        a = ecrecover(digest, v, r, s);
        if (a == address(0)) revert BadSignatures();
    }

    function _depositFor(address exit, uint8 kind, address asset, uint256 amount, bytes32 commitment, bytes calldata proof) private {
        (bool ok, bytes memory ret) = asset.call(abi.encodeWithSelector(0x095ea7b3, address(pool), amount)); // approve
        if (!ok || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
        pool.depositFor(exit, kind, asset, amount, commitment, proof);
    }

    function _checkAssociation(bytes32 aspRoot) private view {
        IScreeningGate gate = pool.gate();
        if (aspRoot != 0) {
            if (address(gate) == address(0) || !gate.isAssociationRoot(aspRoot)) revert UnknownAssociationRoot();
        } else if (address(gate) != address(0) && gate.associationRequired()) {
            revert AssociationRequired();
        }
    }

    function _verify(bytes calldata proof, bytes32[] memory inputs) private {
        for (uint256 i; i < inputs.length; i++) {
            if (uint256(inputs[i]) >= FIELD) revert NotInField();
        }
        if (!transactVerifier.verify(proof, inputs)) revert InvalidProof();
    }

    function _transfer(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount)); // transfer
        if (!ok || token.code.length == 0 || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
    }
}

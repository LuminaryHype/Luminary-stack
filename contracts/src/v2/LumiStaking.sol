// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title LumiStaking (Luminary V2, Elysium)
/// @notice Stake LUMI with a lock; `tierOf` 0–4 by the amount staked while it is locked. A staker may register a tier key
/// (circuits_v2/notes/src/tier.nr: derived from its shielded secret, never its owner key) so it can prove its tier inside
/// the pool without naming its address. Each epoch the relayer posts the Merkle root of every registered (tier key, tier)
/// leaf, rebuilt by anyone from this contract's events (src/shielded/v2/tiers.ts); a root is usable only after
/// CHALLENGE, and the owner or guardian can reject it before then.
contract LumiStaking {
    struct Stake {
        uint128 amount;
        uint64 lockUntil;
    }

    struct Root {
        bytes32 root;
        uint32 leaves;
        uint64 postedAt;
    }

    uint256 public constant EPOCH = 7 days;
    uint256 public constant MIN_LOCK = 7 days;
    uint256 public constant CHALLENGE = 6 hours;
    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    address public immutable lumi;
    address public owner;
    address public pendingOwner;
    address public guardian;
    address public relayer;
    uint128[4] public tierMin; // LUMI (wei) for tiers 1..4, increasing
    mapping(address account => Stake) public stakes;
    mapping(address account => bytes32) public tierKeyOf;
    mapping(bytes32 key => address) public accountOfKey;
    mapping(uint256 epoch => Root) internal _roots;

    event Staked(address indexed account, uint256 amount, uint256 lockUntil);
    event Unstaked(address indexed account, uint256 amount);
    event TierKeySet(address indexed account, bytes32 key);
    event RootPosted(uint256 indexed epoch, bytes32 root, uint256 leaves);
    event RootRejected(uint256 indexed epoch);
    event TierMinSet(uint128[4] tierMin);
    event RolesSet(address guardian, address relayer);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error NotRelayer();
    error NotGuardian();
    error ZeroAddress();
    error BadAmount();
    error BadLock();
    error Locked();
    error BadKey();
    error KeyTaken();
    error BadEpoch();
    error AlreadyPosted();
    error BadTiers();
    error TransferFailed();

    constructor(address owner_, address lumi_, uint128[4] memory tierMin_) {
        if (owner_ == address(0) || lumi_ == address(0)) revert ZeroAddress();
        owner = owner_;
        lumi = lumi_;
        _setTierMin(tierMin_);
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    // --- staking -------------------------------------------------------------

    /// @notice Add `amount` LUMI and lock the whole stake until at least `lockUntil` (a lock only ever extends).
    function stake(uint256 amount, uint64 lockUntil) external {
        Stake storage s = stakes[msg.sender];
        uint64 until = lockUntil > s.lockUntil ? lockUntil : s.lockUntil;
        if (until < block.timestamp + MIN_LOCK) revert BadLock();
        if (amount == 0 && until == s.lockUntil) revert BadAmount();
        if (amount != 0) _pull(msg.sender, amount);
        s.amount += uint128(amount);
        s.lockUntil = until;
        emit Staked(msg.sender, amount, until);
    }

    function unstake(uint256 amount) external {
        Stake storage s = stakes[msg.sender];
        if (block.timestamp < s.lockUntil) revert Locked();
        if (amount == 0 || amount > s.amount) revert BadAmount();
        s.amount -= uint128(amount);
        _send(msg.sender, amount);
        emit Unstaked(msg.sender, amount);
    }

    /// @notice 0 if nothing is locked; else the highest tier whose minimum the stake reaches.
    function tierOf(address account) public view returns (uint8 tier) {
        Stake storage s = stakes[account];
        if (s.lockUntil <= block.timestamp) return 0;
        for (uint8 t = 4; t > 0; t--) {
            if (s.amount >= tierMin[t - 1]) return t;
        }
    }

    function stakeOf(address account) external view returns (uint256 amount, uint256 lockUntil) {
        Stake storage s = stakes[account];
        return (s.amount, s.lockUntil);
    }

    /// @notice Register (or change) this account's tier key. A key belongs to one account.
    function setTierKey(bytes32 key) external {
        if (key == 0 || uint256(key) >= FIELD) revert BadKey();
        if (accountOfKey[key] != address(0)) revert KeyTaken();
        bytes32 old = tierKeyOf[msg.sender];
        if (old != 0) delete accountOfKey[old];
        tierKeyOf[msg.sender] = key;
        accountOfKey[key] = msg.sender;
        emit TierKeySet(msg.sender, key);
    }

    // --- epoch roots ---------------------------------------------------------

    function epochNow() public view returns (uint256) {
        return block.timestamp / EPOCH;
    }

    /// @notice Relayer: the root of the current epoch's (tier key, tier) leaves, taken at the epoch's first block.
    function postRoot(uint256 epoch, bytes32 root, uint32 leaves) external {
        if (msg.sender != relayer) revert NotRelayer();
        if (epoch != epochNow()) revert BadEpoch();
        if (_roots[epoch].postedAt != 0) revert AlreadyPosted();
        if (root == 0 || uint256(root) >= FIELD) revert BadKey();
        _roots[epoch] = Root(root, leaves, uint64(block.timestamp));
        emit RootPosted(epoch, root, leaves);
    }

    /// @notice Owner or guardian, within CHALLENGE: a root that does not match the events; the relayer posts again.
    function rejectRoot(uint256 epoch) external {
        if (msg.sender != owner && msg.sender != guardian) revert NotGuardian();
        Root storage r = _roots[epoch];
        if (r.postedAt == 0 || block.timestamp >= r.postedAt + CHALLENGE) revert BadEpoch();
        delete _roots[epoch];
        emit RootRejected(epoch);
    }

    /// @notice The epoch's root once its challenge window has passed; 0 before.
    function rootOf(uint256 epoch) external view returns (bytes32) {
        Root storage r = _roots[epoch];
        if (r.postedAt == 0 || block.timestamp < r.postedAt + CHALLENGE) return 0;
        return r.root;
    }

    function roots(uint256 epoch) external view returns (Root memory) {
        return _roots[epoch];
    }

    // --- owner ---------------------------------------------------------------

    function setTierMin(uint128[4] calldata tierMin_) external onlyOwner {
        _setTierMin(tierMin_);
    }

    function setRoles(address guardian_, address relayer_) external onlyOwner {
        guardian = guardian_;
        relayer = relayer_;
        emit RolesSet(guardian_, relayer_);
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

    function _setTierMin(uint128[4] memory m) private {
        if (m[0] == 0 || m[1] <= m[0] || m[2] <= m[1] || m[3] <= m[2]) revert BadTiers();
        tierMin = m;
        emit TierMinSet(m);
    }

    function _pull(address from, uint256 amount) private {
        uint256 before = _balance();
        (bool ok, bytes memory ret) = lumi.call(abi.encodeWithSelector(0x23b872dd, from, address(this), amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        if (_balance() - before != amount) revert TransferFailed(); // fee-on-transfer tokens would overstate a stake
    }

    function _send(address to, uint256 amount) private {
        (bool ok, bytes memory ret) = lumi.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _balance() private view returns (uint256) {
        (bool ok, bytes memory ret) = lumi.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }
}

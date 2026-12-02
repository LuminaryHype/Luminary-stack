// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title OperatorBonds, FeeSplitter, BurnRouter, FundingRebate, ListingGov (Luminary V2, Elysium)
/// @notice The LUMI contracts around staking. Burned LUMI goes to the dead address (LUMI has no burn function).
library Tok {
    error TransferFailed();

    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    function balance(address token, address who) internal view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, who));
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }

    function send(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || token.code.length == 0 || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    /// Pulls exactly `amount` (a fee-on-transfer token fails).
    function pull(address token, address from, uint256 amount) internal {
        uint256 before = balance(token, address(this));
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x23b872dd, from, address(this), amount));
        if (!ok || token.code.length == 0 || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
        if (balance(token, address(this)) - before != amount) revert TransferFailed();
    }

    function approve(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, amount));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}

/// @notice Committee members, relayers and RFQ makers lock LUMI behind their role. The owner (the Safe behind the
/// timelock) proposes a slash with its evidence; after CHALLENGE (48 h, public on chain) it executes and the LUMI is
/// burned. Unbonding waits UNBOND_DELAY and stays slashable meanwhile, so a bond cannot run from a pending slash.
contract OperatorBonds {
    struct Bond {
        uint128 bonded;
        uint128 unbonding;
        uint64 unbondAt;
    }

    struct Slash {
        address operator;
        uint128 amount;
        uint64 executableAt;
        bytes32 evidence;
        bool done;
    }

    uint256 public constant CHALLENGE = 48 hours;
    uint256 public constant UNBOND_DELAY = 14 days;

    address public immutable lumi;
    address public owner;
    address public pendingOwner;
    mapping(address operator => Bond) public bonds;
    Slash[] public slashes;

    event Bonded(address indexed operator, uint256 amount);
    event UnbondRequested(address indexed operator, uint256 amount, uint256 at);
    event Withdrawn(address indexed operator, uint256 amount);
    event SlashProposed(uint256 indexed id, address indexed operator, uint256 amount, bytes32 evidence, uint256 executableAt);
    event SlashCancelled(uint256 indexed id);
    event Slashed(uint256 indexed id, address indexed operator, uint256 burned);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error ZeroAddress();
    error BadAmount();
    error TooEarly();
    error BadSlash();

    constructor(address owner_, address lumi_) {
        if (owner_ == address(0) || lumi_ == address(0)) revert ZeroAddress();
        owner = owner_;
        lumi = lumi_;
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    function bond(uint256 amount) external {
        if (amount == 0) revert BadAmount();
        Tok.pull(lumi, msg.sender, amount);
        bonds[msg.sender].bonded += uint128(amount);
        emit Bonded(msg.sender, amount);
    }

    /// @notice Move `amount` to unbonding; it can leave UNBOND_DELAY later (any earlier request's clock restarts).
    function requestUnbond(uint256 amount) external {
        Bond storage b = bonds[msg.sender];
        if (amount == 0 || amount > b.bonded) revert BadAmount();
        b.bonded -= uint128(amount);
        b.unbonding += uint128(amount);
        b.unbondAt = uint64(block.timestamp + UNBOND_DELAY);
        emit UnbondRequested(msg.sender, amount, b.unbondAt);
    }

    function withdraw() external {
        Bond storage b = bonds[msg.sender];
        if (b.unbonding == 0 || block.timestamp < b.unbondAt) revert TooEarly();
        uint256 amount = b.unbonding;
        b.unbonding = 0;
        Tok.send(lumi, msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    function bondOf(address operator) external view returns (uint256) {
        Bond storage b = bonds[operator];
        return uint256(b.bonded) + b.unbonding;
    }

    function proposeSlash(address operator, uint256 amount, bytes32 evidence) external onlyOwner returns (uint256 id) {
        if (operator == address(0) || amount == 0 || evidence == 0) revert BadSlash();
        id = slashes.length;
        uint64 at = uint64(block.timestamp + CHALLENGE);
        slashes.push(Slash(operator, uint128(amount), at, evidence, false));
        emit SlashProposed(id, operator, amount, evidence, at);
    }

    function cancelSlash(uint256 id) external onlyOwner {
        Slash storage s = slashes[id];
        if (s.done) revert BadSlash();
        s.done = true;
        emit SlashCancelled(id);
    }

    /// @notice After the challenge window: burn up to the slash from the bond, then from what is unbonding.
    function executeSlash(uint256 id) external onlyOwner {
        Slash storage s = slashes[id];
        if (s.done) revert BadSlash();
        if (block.timestamp < s.executableAt) revert TooEarly();
        s.done = true;
        Bond storage b = bonds[s.operator];
        uint256 left = s.amount;
        uint256 fromBond = left < b.bonded ? left : b.bonded;
        b.bonded -= uint128(fromBond);
        left -= fromBond;
        uint256 fromUnbonding = left < b.unbonding ? left : b.unbonding;
        b.unbonding -= uint128(fromUnbonding);
        uint256 burned = fromBond + fromUnbonding;
        if (burned != 0) Tok.send(lumi, Tok.DEAD, burned);
        emit Slashed(id, s.operator, burned);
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
}

/// @notice Splits whatever fee token it holds, fixed forever: 80% to the Reserve and operations, 10% to the treasury, 5%
/// to the staking perks budget (TierPerks), 5% to BurnRouter. Anyone may call `distribute`.
contract FeeSplitter {
    uint256 internal constant BPS = 10_000;
    address public immutable reserveOps;
    address public immutable treasury;
    address public immutable perks;
    address public immutable burnRouter;

    event Distributed(address indexed token, uint256 total);

    error ZeroAddress();

    constructor(address reserveOps_, address treasury_, address perks_, address burnRouter_) {
        if (reserveOps_ == address(0) || treasury_ == address(0) || perks_ == address(0) || burnRouter_ == address(0)) revert ZeroAddress();
        reserveOps = reserveOps_;
        treasury = treasury_;
        perks = perks_;
        burnRouter = burnRouter_;
    }

    function shares() external pure returns (uint256[4] memory) {
        return [uint256(8000), 1000, 500, 500];
    }

    function distribute(address token) external {
        uint256 total = Tok.balance(token, address(this));
        if (total == 0) return;
        uint256 toTreasury = (total * 1000) / BPS;
        uint256 toPerks = (total * 500) / BPS;
        uint256 toBurn = (total * 500) / BPS;
        Tok.send(token, treasury, toTreasury);
        Tok.send(token, perks, toPerks);
        Tok.send(token, burnRouter, toBurn);
        Tok.send(token, reserveOps, total - toTreasury - toPerks - toBurn); // the remainder: rounding dust goes here
        emit Distributed(token, total);
    }
}

/// The router of LUMI's Elysium pool (UniswapV2-shaped).
interface ISwapRouter {
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory);
    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        returns (uint256[] memory);
}

/// @notice Burns LUMI: LUMI it receives (fees paid in LUMI) is burned as is; another token is first swapped for LUMI on
/// the configured router, at most `maxImpactBps` worse than the pool's marginal price (a small probe quote), then burned.
contract BurnRouter {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant PROBE = 1000; // the probe quote is 1/1000 of the amount

    address public immutable lumi;
    address public owner;
    ISwapRouter public router; // set once
    uint16 public maxImpactBps = 200;

    event Burned(uint256 amount);
    event Bought(address indexed tokenIn, uint256 amountIn, uint256 lumiOut);
    event RouterSet(address router);
    event MaxImpactSet(uint16 bps);

    error NotOwner();
    error ZeroAddress();
    error AlreadySet();
    error BadAmount();
    error BadImpact();

    constructor(address owner_, address lumi_) {
        if (owner_ == address(0) || lumi_ == address(0)) revert ZeroAddress();
        owner = owner_;
        lumi = lumi_;
    }

    function setRouter(ISwapRouter router_) external {
        if (msg.sender != owner) revert NotOwner();
        if (address(router) != address(0)) revert AlreadySet();
        if (address(router_) == address(0)) revert ZeroAddress();
        router = router_;
        emit RouterSet(address(router_));
    }

    function setMaxImpact(uint16 bps) external {
        if (msg.sender != owner) revert NotOwner();
        if (bps == 0 || bps > 1000) revert BadImpact();
        maxImpactBps = bps;
        emit MaxImpactSet(bps);
    }

    /// @notice Anyone: burn all LUMI held.
    function burn() public {
        uint256 amount = Tok.balance(lumi, address(this));
        if (amount == 0) revert BadAmount();
        Tok.send(lumi, Tok.DEAD, amount);
        emit Burned(amount);
    }

    /// @notice Anyone: swap `amountIn` of `tokenIn` for LUMI within the impact cap, and burn it.
    function buyAndBurn(address tokenIn, uint256 amountIn) external {
        if (address(router) == address(0)) revert ZeroAddress();
        if (tokenIn == lumi || amountIn < PROBE || amountIn > Tok.balance(tokenIn, address(this))) revert BadAmount();
        address[] memory path = new address[](2);
        path[0] = tokenIn;
        path[1] = lumi;
        uint256[] memory probe = router.getAmountsOut(amountIn / PROBE, path);
        uint256 atMarginal = probe[1] * PROBE;
        uint256 minOut = (atMarginal * (BPS - maxImpactBps)) / BPS;
        if (minOut == 0) revert BadImpact();
        Tok.approve(tokenIn, address(router), amountIn);
        uint256 before = Tok.balance(lumi, address(this));
        router.swapExactTokensForTokens(amountIn, minOut, path, address(this), block.timestamp);
        uint256 got = Tok.balance(lumi, address(this)) - before;
        if (got < minOut) revert BadImpact();
        emit Bought(tokenIn, amountIn, got);
        burn();
    }
}

interface IReserve {
    function fund(uint8 product, uint256 amount) external;
}

/// @notice The treasury-funded share of Square Note funding for stakers, paid into the Reserve so a staker's discount
/// never reduces what the vault collects. The keeper pays at most `budget` per epoch.
contract FundingRebate {
    uint256 public constant EPOCH = 7 days;

    address public immutable token;
    IReserve public immutable reserve;
    address public owner;
    address public keeper;
    uint256 public budget; // per epoch
    mapping(uint256 epoch => uint256) public paid;

    event Paid(uint8 indexed product, uint256 amount, bytes32 reason);
    event Set(address keeper, uint256 budget);

    error NotOwner();
    error NotKeeper();
    error ZeroAddress();
    error OverBudget();

    constructor(address owner_, address token_, IReserve reserve_) {
        if (owner_ == address(0) || token_ == address(0) || address(reserve_) == address(0)) revert ZeroAddress();
        owner = owner_;
        token = token_;
        reserve = reserve_;
    }

    function set(address keeper_, uint256 budget_) external {
        if (msg.sender != owner) revert NotOwner();
        keeper = keeper_;
        budget = budget_;
        emit Set(keeper_, budget_);
    }

    function pay(uint8 product, uint256 amount, bytes32 reason) external {
        if (msg.sender != keeper) revert NotKeeper();
        uint256 epoch = block.timestamp / EPOCH;
        if (paid[epoch] + amount > budget) revert OverBudget();
        paid[epoch] += amount;
        Tok.approve(token, address(reserve), amount);
        reserve.fund(product, amount);
        emit Paid(product, amount, reason);
    }
}

interface IStakes {
    function stakeOf(address account) external view returns (uint256 amount, uint256 lockUntil);
}

/// @notice Market listing proposals: `propose` burns PROPOSAL_COST LUMI; stakers signal with their locked stake (it must
/// stay locked past the vote's end, so it cannot vote twice through another account); the Safe queues the winner in
/// MarketRegistry behind the timelock. Signals only: nothing here lists a market.
contract ListingGov {
    struct Proposal {
        address proposer;
        bytes32 spec; // hash of the market spec (MarketRegistry.Market, ABI-encoded)
        uint64 end;
        uint256 support;
        string uri;
    }

    uint256 public constant VOTE_PERIOD = 7 days;
    uint256 public constant PROPOSAL_COST = 10_000e18;

    address public immutable lumi;
    IStakes public immutable staking;
    Proposal[] internal _proposals;
    mapping(uint256 id => mapping(address voter => bool)) public voted;

    event Proposed(uint256 indexed id, address indexed proposer, bytes32 spec, string uri, uint256 end);
    event Voted(uint256 indexed id, address indexed voter, uint256 weight);

    error ZeroAddress();
    error BadSpec();
    error Closed();
    error AlreadyVoted();
    error NoStake();

    constructor(address lumi_, IStakes staking_) {
        if (lumi_ == address(0) || address(staking_) == address(0)) revert ZeroAddress();
        lumi = lumi_;
        staking = staking_;
    }

    function propose(bytes32 spec, string calldata uri) external returns (uint256 id) {
        if (spec == 0) revert BadSpec();
        Tok.pull(lumi, msg.sender, PROPOSAL_COST);
        Tok.send(lumi, Tok.DEAD, PROPOSAL_COST);
        id = _proposals.length;
        uint64 end = uint64(block.timestamp + VOTE_PERIOD);
        _proposals.push(Proposal(msg.sender, spec, end, 0, uri));
        emit Proposed(id, msg.sender, spec, uri, end);
    }

    function vote(uint256 id) external {
        Proposal storage p = _proposals[id];
        if (block.timestamp >= p.end) revert Closed();
        if (voted[id][msg.sender]) revert AlreadyVoted();
        (uint256 amount, uint256 lockUntil) = staking.stakeOf(msg.sender);
        if (amount == 0 || lockUntil < p.end) revert NoStake();
        voted[id][msg.sender] = true;
        p.support += amount;
        emit Voted(id, msg.sender, amount);
    }

    function proposals(uint256 id) external view returns (Proposal memory) {
        return _proposals[id];
    }

    function count() external view returns (uint256) {
        return _proposals.length;
    }
}

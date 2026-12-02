// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title Reserve (Luminary V2, HyperEVM)
/// @notice Gap cover and hedge carry for the leveraged products, kept apart per product: a loss on one product can never
/// be paid from another's balance. Anyone funds it (the treasury seeds it, fee shares flow in); only the drawer (the V2
/// settlement, set once) draws, and every draw carries a reason code. The owner cannot take anything out.
contract Reserve {
    uint8 public constant TICKETS = 0;
    uint8 public constant PERPS = 1;
    uint8 public constant SQUARE = 2;
    uint8 public constant PRODUCTS = 3; // product ids below this

    address public immutable token; // the quote token (USDC)
    address public owner;
    address public pendingOwner;
    address public drawer; // set once

    mapping(uint8 product => uint256) public balanceOf;

    event Funded(uint8 indexed product, address indexed from, uint256 amount);
    event Drawn(uint8 indexed product, address indexed to, uint256 amount, bytes32 indexed reason);
    event DrawerSet(address drawer);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error NotDrawer();
    error AlreadySet();
    error ZeroAddress();
    error BadProduct();
    error BadAmount();
    error Insufficient();
    error TransferFailed();

    constructor(address owner_, address token_) {
        if (owner_ == address(0) || token_ == address(0)) revert ZeroAddress();
        owner = owner_;
        token = token_;
        emit OwnershipTransferred(address(0), owner_);
    }

    /// @notice Add `amount` of the token to `product`'s balance. Counts what actually arrived.
    function fund(uint8 product, uint256 amount) external {
        if (product >= PRODUCTS) revert BadProduct();
        if (amount == 0) revert BadAmount();
        uint256 before = _balance();
        _call(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amount)); // transferFrom
        uint256 arrived = _balance() - before;
        balanceOf[product] += arrived;
        emit Funded(product, msg.sender, arrived);
    }

    /// @notice Drawer only: pay `amount` of `product`'s balance to `to`, for `reason`.
    function draw(uint8 product, uint256 amount, address to, bytes32 reason) external {
        if (msg.sender != drawer) revert NotDrawer();
        if (product >= PRODUCTS) revert BadProduct();
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert BadAmount();
        if (amount > balanceOf[product]) revert Insufficient();
        balanceOf[product] -= amount;
        _call(abi.encodeWithSelector(0xa9059cbb, to, amount)); // transfer
        emit Drawn(product, to, amount, reason);
    }

    /// Set once: who may draw.
    function setDrawer(address drawer_) external {
        if (msg.sender != owner) revert NotOwner();
        if (drawer != address(0)) revert AlreadySet();
        if (drawer_ == address(0)) revert ZeroAddress();
        drawer = drawer_;
        emit DrawerSet(drawer_);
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
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this))); // balanceOf
        if (!ok || ret.length < 32) revert TransferFailed();
        return abi.decode(ret, (uint256));
    }

    /// Tolerates tokens that return nothing; rejects false returns and non-contracts.
    function _call(bytes memory data) private {
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
    }
}

// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IPrintRegistry, IProofVerifier, IScreeningGate} from "../../src/Interfaces.sol";
import {PrintRegistry} from "../../src/PrintRegistry.sol";
import {MarketRegistry} from "../../src/v2/MarketRegistry.sol";
import {PoolV2} from "../../src/v2/PoolV2.sol";
import {ERC20} from "../mocks/ERC20.sol";

/// Accepts (or rejects) every proof and records the public inputs it was asked to check; the circuits' own tests cover
/// the proofs (circuits_v2).
contract Recorder is IProofVerifier {
    bool public accept = true;
    bytes32[] public last;

    function setAccept(bool a) external {
        accept = a;
    }

    function verify(bytes calldata, bytes32[] calldata inputs) external returns (bool) {
        last = inputs;
        return accept;
    }

    function input(uint256 i) external view returns (bytes32) {
        return last[i];
    }

    function count() external view returns (uint256) {
        return last.length;
    }
}

contract Token is ERC20 {
    constructor() ERC20("USD Coin", "USDC", 6) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// Keeps 1% of every transfer: a pool note must hold exactly what arrived, so deposits of it fail.
contract FeeToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount - amount / 100; // 1% vanishes on the way
        return true;
    }
}

contract Gate is IScreeningGate {
    mapping(address => bool) public blocked;
    bool public associationRequired;
    mapping(bytes32 => bool) public isAssociationRoot;

    function allowed(address a) external view returns (bool) {
        return !blocked[a];
    }

    function set(address a, bool b, bool required, bytes32 root) external {
        blocked[a] = b;
        associationRequired = required;
        isAssociationRoot[root] = true;
    }
}

/// A gate that fails every call: transact without movement and the ragequit never need it.
contract RevertingGate is IScreeningGate {
    function allowed(address) external pure returns (bool) {
        revert();
    }

    function associationRequired() external pure returns (bool) {
        revert();
    }

    function isAssociationRoot(bytes32) external pure returns (bool) {
        revert();
    }
}

contract PoolV2Test is Test {
    PoolV2 pool;
    MarketRegistry registry;
    Recorder depositV;
    Recorder treeV;
    Recorder transactV;
    Recorder orderV;
    Recorder clearV;
    Recorder reclaimV;
    PrintRegistry prints;
    Token usdc;
    address owner = makeAddr("timelock");
    address guardian = makeAddr("safe");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address relayer = makeAddr("relayer");
    uint256 constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    function setUp() public {
        registry = new MarketRegistry(owner, guardian);
        depositV = new Recorder();
        treeV = new Recorder();
        transactV = new Recorder();
        orderV = new Recorder();
        clearV = new Recorder();
        reclaimV = new Recorder();
        prints = new PrintRegistry();
        pool = new PoolV2(owner, PoolV2.Verifiers(depositV, treeV, transactV, orderV, clearV, reclaimV), registry, IPrintRegistry(address(prints)));
        prints.setWriter(address(pool));
        usdc = new Token();
        vm.startPrank(owner);
        pool.setToken(address(usdc), true);
        pool.setToken(address(0), true);
        pool.setGuardian(guardian);
        vm.stopPrank();
        usdc.mint(alice, 1_000e6);
        vm.prank(alice);
        usdc.approve(address(pool), type(uint256).max);
        vm.deal(alice, 10 ether);
    }

    function _deposit(uint8 kind, uint256 amount, bytes32 c) internal {
        vm.prank(alice);
        pool.deposit(kind, address(usdc), amount, c, "");
    }

    function _tx(uint8 kind, uint256 released, uint256 fee) internal view returns (PoolV2.Transaction memory t) {
        t.root = pool.root();
        t.nullifiers = [bytes32(uint256(11)), bytes32(uint256(12))];
        t.outputs = [bytes32(uint256(21)), bytes32(uint256(22))];
        t.kind = kind;
        t.asset = address(usdc);
        t.released = released;
        t.fee = fee;
        t.to = alice;
        t.relayer = relayer;
    }

    function test_deposit_checks_kind_asset_amount_and_label_in_circuit_order() public {
        uint256 label = pool.depositLabel(alice);
        _deposit(1, 100e6, bytes32(uint256(7)));
        assertEq(depositV.count(), 5);
        assertEq(depositV.input(0), bytes32(uint256(7)), "commitment");
        assertEq(depositV.input(1), bytes32(uint256(1)), "kind: margin");
        assertEq(depositV.input(2), bytes32(uint256(uint160(address(usdc)))), "asset");
        assertEq(depositV.input(3), bytes32(uint256(100e6)), "amount");
        assertEq(depositV.input(4), bytes32(label), "label");
        assertEq(usdc.balanceOf(address(pool)), 100e6);
        assertEq(pool.commitmentCount(), 1);
        assertTrue(pool.depositLabel(alice) != label, "next deposit, next label");
    }

    function test_only_asset_and_margin_notes_are_deposited() public {
        for (uint8 k = 2; k < 8; k++) {
            vm.prank(alice);
            vm.expectRevert(PoolV2.BadKind.selector);
            pool.deposit(k, address(usdc), 1e6, bytes32(uint256(7)), "");
        }
    }

    function test_deposit_rules() public {
        vm.startPrank(alice);
        vm.expectRevert(PoolV2.AssetNotAllowed.selector);
        pool.deposit(0, address(0xBEEF), 1, bytes32(uint256(7)), "");
        vm.expectRevert(PoolV2.BadAmount.selector);
        pool.deposit(0, address(usdc), 0, bytes32(uint256(7)), "");
        vm.expectRevert(PoolV2.NotInField.selector);
        pool.deposit(0, address(usdc), 1, bytes32(FIELD), "");
        vm.expectRevert(PoolV2.BadAmount.selector); // native amount must equal msg.value
        pool.deposit{value: 1 ether}(0, address(0), 2 ether, bytes32(uint256(7)), "");
        pool.deposit{value: 1 ether}(0, address(0), 1 ether, bytes32(uint256(7)), "");
        vm.stopPrank();
        assertEq(address(pool).balance, 1 ether);

        depositV.setAccept(false);
        vm.prank(alice);
        vm.expectRevert(PoolV2.InvalidProof.selector);
        pool.deposit(0, address(usdc), 1, bytes32(uint256(7)), "");
    }

    function test_a_fee_on_transfer_token_cannot_overstate_a_note() public {
        FeeToken fee = new FeeToken();
        fee.mint(alice, 100e18);
        vm.prank(owner);
        pool.setToken(address(fee), true);
        vm.startPrank(alice);
        fee.approve(address(pool), type(uint256).max);
        vm.expectRevert(PoolV2.BadAmount.selector);
        pool.deposit(0, address(fee), 10e18, bytes32(uint256(7)), "");
        vm.stopPrank();
    }

    function test_screening_gate_blocks_deposits_only() public {
        Gate gate = new Gate();
        gate.set(alice, true, false, bytes32(0));
        vm.prank(owner);
        pool.setGate(gate);
        vm.prank(alice);
        vm.expectRevert(PoolV2.Blocked.selector);
        pool.deposit(0, address(usdc), 1e6, bytes32(uint256(7)), "");
    }

    function test_tree_advances_with_the_queued_commitments() public {
        _deposit(0, 1e6, bytes32(uint256(7)));
        _deposit(1, 2e6, bytes32(uint256(8)));
        pool.advanceTree(2, bytes32(uint256(99)), "");
        assertEq(treeV.input(0), pool.EMPTY_ROOT());
        assertEq(treeV.input(2), bytes32(uint256(7)));
        assertEq(treeV.input(3), bytes32(uint256(8)));
        assertEq(treeV.input(18), bytes32(uint256(2)), "count");
        assertEq(pool.root(), bytes32(uint256(99)));
        assertTrue(pool.knownRoot(bytes32(uint256(99))));
        vm.expectRevert(PoolV2.BadCount.selector);
        pool.advanceTree(1, bytes32(uint256(100)), "");
    }

    function test_transact_checks_kind_and_pays_out() public {
        _deposit(0, 100e6, bytes32(uint256(7)));
        PoolV2.Transaction memory t = _tx(0, 40e6, 1e6);
        pool.transact(t, "", "memo");
        assertEq(transactV.count(), 12);
        assertEq(transactV.input(6), bytes32(uint256(0)), "kind");
        assertEq(transactV.input(7), bytes32(uint256(uint160(address(usdc)))), "asset");
        assertEq(transactV.input(8), bytes32(uint256(40e6)), "released");
        assertEq(transactV.input(10), pool.context(alice, relayer, 1e6), "context");
        assertEq(transactV.input(11), bytes32(0), "label private");
        assertEq(usdc.balanceOf(alice), 940e6);
        assertEq(usdc.balanceOf(relayer), 1e6);
        assertEq(pool.commitmentCount(), 3, "two outputs queued");

        vm.expectRevert(PoolV2.NoteSpent.selector);
        pool.transact(t, "", "memo");
    }

    function test_positions_and_other_kinds_never_move_through_transact() public {
        _deposit(0, 100e6, bytes32(uint256(7)));
        for (uint8 k = 2; k < 6; k++) {
            PoolV2.Transaction memory t = _tx(k, 1e6, 0);
            vm.expectRevert(PoolV2.BadKind.selector);
            pool.transact(t, "", "");
        }
    }

    function test_transact_rejects_unknown_roots_and_reused_nullifiers() public {
        PoolV2.Transaction memory t = _tx(0, 0, 0);
        t.root = bytes32(uint256(5));
        vm.expectRevert(PoolV2.UnknownRoot.selector);
        pool.transact(t, "", "");
        t = _tx(0, 0, 0);
        t.nullifiers[1] = t.nullifiers[0];
        vm.expectRevert(PoolV2.NoteSpent.selector);
        pool.transact(t, "", "");
    }

    function test_moving_value_needs_an_association_root_where_the_gate_asks() public {
        _deposit(0, 100e6, bytes32(uint256(7)));
        Gate gate = new Gate();
        gate.set(address(0), false, true, bytes32(uint256(555)));
        vm.prank(owner);
        pool.setGate(gate);
        PoolV2.Transaction memory t = _tx(0, 10e6, 0);
        vm.expectRevert(PoolV2.AssociationRequired.selector);
        pool.transact(t, "", "");
        t.aspRoot = bytes32(uint256(556));
        vm.expectRevert(PoolV2.UnknownAssociationRoot.selector);
        pool.transact(t, "", "");
        t.aspRoot = bytes32(uint256(555));
        pool.transact(t, "", "");
        assertEq(usdc.balanceOf(alice), 910e6);
    }

    function test_pause_blocks_entries_never_exits() public {
        uint256 label = pool.depositLabel(alice);
        _deposit(0, 100e6, bytes32(uint256(7)));
        vm.prank(alice);
        vm.expectRevert(PoolV2.NotGuardian.selector);
        pool.pauseEntries();
        vm.prank(guardian);
        pool.pauseEntries();

        vm.prank(alice);
        vm.expectRevert(PoolV2.IsPaused.selector);
        pool.deposit(0, address(usdc), 1e6, bytes32(uint256(8)), "");

        // exits stay open, even through a gate that fails every call
        RevertingGate failing = new RevertingGate();
        vm.prank(owner);
        pool.setGate(failing);
        pool.transact(_tx(0, 0, 0), "", ""); // a private transfer: no value leaves, the gate is not asked
        PoolV2.Transaction memory r = _tx(0, 50e6, 0);
        r.nullifiers = [bytes32(uint256(31)), bytes32(uint256(32))];
        pool.ragequit(r, 0, "", "");
        assertEq(transactV.input(11), bytes32(label), "the ragequit shows its label");
        assertEq(usdc.balanceOf(alice), 950e6);

        vm.prank(guardian);
        vm.expectRevert(PoolV2.NotOwner.selector);
        pool.resumeEntries();
        vm.prank(owner);
        pool.resumeEntries();
        assertFalse(pool.entriesPaused());
    }

    function test_ragequit_rules() public {
        _deposit(0, 100e6, bytes32(uint256(7)));
        PoolV2.Transaction memory r = _tx(0, 10e6, 0);
        vm.expectRevert(PoolV2.BadAmount.selector);
        pool.ragequit(r, 1, "", ""); // alice made one deposit: nonce 1 does not exist yet
        r.fee = 1;
        vm.expectRevert(PoolV2.BadAmount.selector);
        pool.ragequit(r, 0, "", "");
        r.fee = 0;
        r.aspRoot = bytes32(uint256(1));
        vm.expectRevert(PoolV2.BadAmount.selector);
        pool.ragequit(r, 0, "", "");
        r.aspRoot = 0;
        r.to = bob; // pays only the depositor: bob has no deposit 0
        vm.expectRevert(PoolV2.BadAmount.selector);
        pool.ragequit(r, 0, "", "");
    }

    function test_labels_are_bound_to_this_pool() public {
        PoolV2 other = new PoolV2(owner, PoolV2.Verifiers(depositV, treeV, transactV, orderV, clearV, reclaimV), registry, IPrintRegistry(address(prints)));
        assertTrue(other.labelOf(alice, 0) != pool.labelOf(alice, 0));
        assertTrue(pool.labelOf(alice, 0) >= 2);
    }

    function test_only_the_owner_configures() public {
        vm.startPrank(guardian);
        vm.expectRevert(PoolV2.NotOwner.selector);
        pool.setToken(address(1), true);
        vm.expectRevert(PoolV2.NotOwner.selector);
        pool.setGate(IScreeningGate(address(0)));
        vm.expectRevert(PoolV2.NotOwner.selector);
        pool.setDepositFee(relayer, 1);
        vm.stopPrank();
        vm.prank(owner);
        vm.expectRevert(PoolV2.BadFee.selector);
        pool.setDepositFee(relayer, 0.002 ether);
    }

    function testFuzz_deposit_amount_bounds(uint256 amount) public {
        vm.assume(amount > 1_000e6);
        vm.prank(alice);
        vm.expectRevert(); // more than alice holds, or above uint128
        pool.deposit(0, address(usdc), amount, bytes32(uint256(7)), "");
    }
}

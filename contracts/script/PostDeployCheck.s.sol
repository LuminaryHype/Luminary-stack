// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {AuctionPool} from "../src/AuctionPool.sol";
import {IPriceFeed} from "../src/Interfaces.sol";
import {MirroredFeed, PriceMirror, PriceRelay} from "../src/PriceFeeds.sol";
import {Market, Markets} from "./Markets.sol";
import {PrintRegistry} from "../src/PrintRegistry.sol";
import {RfqDesk} from "../src/RfqDesk.sol";
import {ScreeningGate} from "../src/ScreeningGate.sol";

interface ISafe {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

interface IDecimals {
    function decimals() external view returns (uint8);
}

/// @title PostDeployCheck
/// @notice Read-only check that a live deployment is this build, owned and wired as intended. It never broadcasts.
///   forge build && forge script script/PostDeployCheck.s.sol --rpc-url elysium
///   forge script script/PostDeployCheck.s.sol --rpc-url hyperevm --sig "runRelay()"   (the HyperEVM side)
/// Reads deployments/<chainId>.json (written by Deploy.s.sol). Every failed check is logged; any failure reverts.
///   1. bytecode: every contract, verifier (and each verifier's linked libraries) and the timelock match this build
///      (immutable values, library addresses and the compiler's metadata tail masked; the libraries are checked at the addresses linked in)
///   2. ownership: the pool and the gate are owned by the timelock, with no pending transfer; the timelock waits
///      48 hours, the Safe is its only proposer, canceller and executor, the deployer holds no role; the Safe is the
///      official SafeL2 with the manifest's signers and a threshold of 2
///   3. wiring: desk (set once), print writer, gate (association required), verifiers, scheduler and poster (the
///      operator; never the deployer), the Safe as guardian, RfqDesk → pool
///   4. markets: Deploy.s.sol's listed markets (the unit of the token's decimals, ±5% band, 25-hour staleness, the
///      manifest's feed, a minimum lock at least Deploy.s.sol's) and USDC as quote (minimum lock at least Deploy.s.sol's);
///      each feed is this build's MirroredFeed of the PriceMirror (this build, trusting the manifest's PriceRelay) in the
///      relay's order, and answers; tokens have their expected decimals. runRelay() checks PriceRelay on HyperEVM: this
///      build, Elysium's Inbox, the mirror, and the Chainlink feeds in the mirror's order
///   5. state: deposits open; the fee is Deploy.s.sol's and its notes go to the manifest's feeOwner; a deposit fee, if
///      any, is in bounds and paid to the operator
///   6. gate: no sanctions oracle, or one with code; the operator, the Safe and the pool are not blocked
contract PostDeployCheck is Script {
    struct ImmutableRef {
        uint256 length;
        uint256 start;
    }

    address internal constant SAFE_L2_SINGLETON = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    uint256 internal constant TIMELOCK_DELAY = 48 hours;
    // Deploy.s.sol's values: the fee, and the minimum locks (raising them is fine, lowering them is not)
    uint16 internal constant FEE_BPS = 5;
    uint256 internal failures;

    function run() external virtual {
        check(vm.readFile(string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), ".json")));
    }

    /// On HyperEVM: PriceRelay is this build, sending the mirror's feeds to the mirror through Elysium's Inbox.
    function runRelay() external {
        checkRelay(vm.readFile(string.concat(vm.projectRoot(), "/deployments/", vm.toString(Markets.ELYSIUM), ".json")));
    }

    function checkRelay(string memory json) public {
        failures = 0;
        PriceRelay relay = PriceRelay(vm.parseJsonAddress(json, ".PriceRelay"));
        _same(address(relay), "PriceFeeds.sol", "PriceRelay");
        _check(address(relay.inbox()) == address(Markets.INBOX), "relay sends through Elysium's Inbox", address(relay));
        _check(relay.mirror() == vm.parseJsonAddress(json, ".PriceMirror"), "relay sends to the manifest's mirror", address(relay));
        (address[] memory want,) = Markets.relayed();
        address[] memory feeds = relay.feeds();
        bool same = feeds.length == want.length;
        for (uint256 i; same && i < want.length; i++) same = feeds[i] == want[i] && _answers(feeds[i]) && _decimals(feeds[i]) == 8;
        _check(same, "relay reads the Chainlink feeds in the mirror's order", address(relay));
        if (failures > 0) revert(string.concat("relay check FAILED: ", vm.toString(failures), " problem(s)"));
        console2.log("relay check PASSED on chain", block.chainid);
    }

    /// Runs every check against the manifest `json`; reverts naming the count when any fails.
    function check(string memory json) public {
        failures = 0;
        AuctionPool pool = AuctionPool(vm.parseJsonAddress(json, ".AuctionPool"));
        RfqDesk desk = RfqDesk(vm.parseJsonAddress(json, ".RfqDesk"));
        ScreeningGate gate = ScreeningGate(vm.parseJsonAddress(json, ".ScreeningGate"));
        PrintRegistry prints = PrintRegistry(vm.parseJsonAddress(json, ".PrintRegistry"));
        TimelockController timelock = TimelockController(payable(vm.parseJsonAddress(json, ".owner")));
        address operator = vm.parseJsonAddress(json, ".operator");
        address deployer = vm.parseJsonAddress(json, ".deployer");

        // 1. bytecode
        _same(address(pool), "AuctionPool.sol", "AuctionPool");
        _same(address(desk), "RfqDesk.sol", "RfqDesk");
        _same(address(gate), "ScreeningGate.sol", "ScreeningGate");
        _same(address(prints), "PrintRegistry.sol", "PrintRegistry");
        _same(vm.parseJsonAddress(json, ".DisclosureRegistry"), "DisclosureRegistry.sol", "DisclosureRegistry");
        _same(address(timelock), "TimelockController.sol", "TimelockController");
        _same(address(pool.depositVerifier()), "DepositVerifier.sol", "HonkVerifier");
        _same(address(pool.treeVerifier()), "TreeUpdateVerifier.sol", "HonkVerifier");
        _same(address(pool.transactVerifier()), "TransactVerifier.sol", "HonkVerifier");
        _same(address(pool.orderVerifier()), "OrderValidityVerifier.sol", "HonkVerifier");
        _same(address(pool.clearVerifier()), "AuctionClearVerifier.sol", "HonkVerifier");
        _same(address(pool.reclaimVerifier()), "ReclaimVerifier.sol", "HonkVerifier");
        _same(address(desk.rfqVerifier()), "RfqCrossVerifier.sol", "HonkVerifier");

        // 2. ownership
        _checkOwnership(json, pool, gate, timelock);

        // 3. wiring
        _check(pool.desk() == address(desk), "pool.desk is the RfqDesk", address(pool));
        _check(address(desk.pool()) == address(pool), "RfqDesk.pool is the pool", address(desk));
        _check(address(pool.prints()) == address(prints) && prints.writer() == address(pool), "PrintRegistry wiring", address(prints));
        _check(address(pool.gate()) == address(gate) && gate.associationRequired(), "gate set, association required", address(pool));
        _check(pool.scheduler(operator) && !pool.scheduler(deployer), "operator (not the deployer) schedules auctions", address(pool));
        _check(pool.guardian() == vm.parseJsonAddress(json, ".safe"), "the Safe is the guardian", address(pool));
        _check(gate.poster() == operator, "operator posts association roots", address(gate));

        // 4. markets
        _checkMarkets(json, pool);

        // 5. state
        _check(!pool.depositsPaused(), "deposits open", address(pool));
        _check(pool.feeBps() == FEE_BPS, "settlement fee is Deploy.s.sol's", address(pool));
        _check(pool.feeOwner() == vm.parseJsonBytes32(json, ".feeOwner"), "fee notes go to the manifest's feeOwner", address(pool));
        uint256 depositFee = pool.depositFee();
        _check(
            depositFee <= pool.MAX_DEPOSIT_FEE() && (depositFee == 0 || pool.feeRecipient() == operator),
            "deposit fee in bounds and paid to the operator",
            address(pool)
        );

        // 6. gate
        address sanctions = address(gate.sanctions());
        _check(sanctions == address(0) || sanctions.code.length > 0, "sanctions oracle unset or has code", address(gate));
        _check(
            !gate.blocked(operator) && !gate.blocked(vm.parseJsonAddress(json, ".safe")) && !gate.blocked(address(pool)),
            "operator, Safe and pool not blocked",
            address(gate)
        );

        if (failures > 0) revert(string.concat("post-deploy check FAILED: ", vm.toString(failures), " problem(s)"));
        console2.log("post-deploy check PASSED on chain", block.chainid);
    }

    function _checkOwnership(string memory json, AuctionPool pool, ScreeningGate gate, TimelockController timelock) internal {
        address safe = vm.parseJsonAddress(json, ".safe");
        address operator = vm.parseJsonAddress(json, ".operator");
        address deployer = vm.parseJsonAddress(json, ".deployer");
        _check(pool.owner() == address(timelock) && pool.pendingOwner() == address(0), "AuctionPool owned by the timelock", address(pool));
        _check(gate.owner() == address(timelock) && gate.pendingOwner() == address(0), "ScreeningGate owned by the timelock", address(gate));
        _check(timelock.getMinDelay() == TIMELOCK_DELAY, "timelock delay is 48 hours", address(timelock));
        bytes32[4] memory roles = [timelock.PROPOSER_ROLE(), timelock.CANCELLER_ROLE(), timelock.EXECUTOR_ROLE(), timelock.DEFAULT_ADMIN_ROLE()];
        for (uint256 i; i < 3; i++) {
            _check(timelock.hasRole(roles[i], safe), "the Safe holds every timelock role", address(timelock));
            _check(!timelock.hasRole(roles[i], operator), "the operator holds no timelock role", address(timelock));
            _check(!timelock.hasRole(roles[i], address(0)), "no open timelock role", address(timelock));
        }
        for (uint256 i; i < 4; i++) {
            _check(!timelock.hasRole(roles[i], deployer), "the deployer holds no timelock role", address(timelock));
        }
        _check(
            timelock.hasRole(roles[3], address(timelock)) && !timelock.hasRole(roles[3], safe),
            "the timelock is its own admin (role changes wait 48 hours)",
            address(timelock)
        );
        _checkSafe(json, safe);
    }

    function _checkMarkets(string memory json, AuctionPool pool) internal {
        PriceMirror mirror = PriceMirror(vm.parseJsonAddress(json, ".PriceMirror"));
        _same(address(mirror), "PriceFeeds.sol", "PriceMirror");
        _check(mirror.relay() == vm.parseJsonAddress(json, ".PriceRelay"), "mirror trusts the manifest's relay", address(mirror));
        (, string[] memory descriptions) = Markets.relayed();
        MirroredFeed[] memory feeds = mirror.feeds();
        if (feeds.length != descriptions.length) return _fail("mirror feeds: count", address(mirror));
        for (uint256 i; i < feeds.length; i++) {
            _same(address(feeds[i]), "PriceFeeds.sol", "MirroredFeed");
            _check(
                feeds[i].mirror() == address(mirror) && keccak256(bytes(feeds[i].description())) == keccak256(bytes(descriptions[i])),
                string.concat(descriptions[i], " mirrored feed"),
                address(feeds[i])
            );
        }
        Market[] memory m = Markets.list();
        for (uint256 i; i < m.length; i++) {
            address token = vm.parseJsonAddress(json, string.concat(".tokens.", m[i].symbol));
            address feed = vm.parseJsonAddress(json, string.concat(".feeds.", m[i].symbol));
            (address f, uint88 unit, bool listed, uint16 capBps, uint32 maxAge) = pool.markets(token);
            _check(
                token == m[i].token && feed == address(feeds[i]) && f == feed && unit == Markets.unitOf(m[i].decimals) && listed
                    && capBps == Markets.CAP_BPS && maxAge == Markets.MAX_AGE,
                string.concat(m[i].symbol, " market"),
                token
            );
            _check(pool.minLock(token) >= m[i].minLock, string.concat(m[i].symbol, " minimum lock"), token);
            _check(_decimals(token) == m[i].decimals && _decimals(feed) == 8 && _answers(feed), string.concat(m[i].symbol, " token and feed"), token);
        }
        address usdc = vm.parseJsonAddress(json, ".tokens.USDC");
        address usdcFeed = vm.parseJsonAddress(json, ".feeds.USDC");
        _check(usdc == Markets.USDC && usdcFeed == address(feeds[m.length]), "USDC is Deploy.s.sol's quote token and feed", usdc);
        (address uf, uint88 usdcUnit, bool usdcListed,, uint32 usdcAge) = pool.markets(usdc);
        _check(uf == usdcFeed && usdcUnit == 1 && !usdcListed && usdcAge == Markets.MAX_AGE, "USDC quote market", usdc);
        _check(pool.minLock(usdc) >= Markets.QUOTE_MIN_LOCK, "USDC minimum lock", usdc);
        _check(_decimals(usdc) == 6 && _decimals(usdcFeed) == 8 && _answers(usdcFeed), "USDC token and feed", usdc);
    }

    /// The Safe is a proxy of the official SafeL2 singleton (slot 0), with the manifest's signers and threshold 2.
    function _checkSafe(string memory json, address safe) internal {
        if (safe.code.length == 0) return _fail("Safe: no code", safe);
        if (block.chainid == Markets.ELYSIUM) {
            _check(address(uint160(uint256(vm.load(safe, 0)))) == SAFE_L2_SINGLETON, "Safe runs the official SafeL2 v1.4.1", safe);
        }
        address[] memory want = vm.parseJsonAddressArray(json, ".safeSigners");
        try ISafe(safe).getOwners() returns (address[] memory owners) {
            bool same = owners.length == want.length;
            for (uint256 i; same && i < want.length; i++) {
                bool found;
                for (uint256 j; j < owners.length; j++) found = found || owners[j] == want[i];
                same = found;
            }
            _check(same, "Safe signers are the manifest's", safe);
            _check(ISafe(safe).getThreshold() == 2, "Safe threshold is 2", safe);
        } catch {
            _fail("Safe: getOwners failed", safe);
        }
    }

    function _decimals(address a) internal view returns (uint256) {
        try IDecimals(a).decimals() returns (uint8 d) {
            return d;
        } catch {
            return type(uint256).max;
        }
    }

    /// The feed answers a positive price (its freshness is the pool's business at each pin). A mirrored feed answers once
    /// the relay's first ticket has landed.
    function _answers(address feed) internal view returns (bool) {
        try IPriceFeed(feed).latestRoundData() returns (uint80, int256 answer, uint256, uint256, uint80) {
            return answer > 0;
        } catch {
            return false;
        }
    }

    /// The live runtime code equals this build's, with the immutable values (constructor arguments) masked out.
    function _same(address a, string memory file, string memory name) internal {
        bytes memory live = a.code;
        if (live.length == 0) return _fail(string.concat(name, ": no code"), a);
        string memory art = vm.readFile(string.concat(vm.projectRoot(), "/out/", file, "/", name, ".json"));
        // linked library addresses (the Honk verifiers') are placeholders in the artifact: zero them, mask them below
        string memory object = vm.parseJsonString(art, ".deployedBytecode.object");
        for (uint256 at = vm.indexOf(object, "__$"); at != type(uint256).max; at = vm.indexOf(object, "__$")) {
            object = vm.replace(object, _slice(object, at, 40), "0000000000000000000000000000000000000000");
        }
        bytes memory local = vm.parseBytes(object);
        if (local.length != live.length) return _fail(string.concat(file, ": runtime size differs from this build"), a);
        // a library's runtime code starts with PUSH20 <its own address> (call protection), zero in the artifact
        if (local.length > 21 && local[0] == 0x73) {
            bool placeholder = true;
            for (uint256 k = 1; k <= 20; k++) placeholder = placeholder && local[k] == 0;
            if (placeholder) for (uint256 k = 1; k <= 20; k++) live[k] = 0;
        }
        _maskMetadata(live, local);
        _mask(art, ".deployedBytecode.immutableReferences", live, local);
        string[] memory files = _keys(art, ".deployedBytecode.linkReferences");
        for (uint256 i; i < files.length; i++) {
            string memory path = string.concat(".deployedBytecode.linkReferences['", files[i], "']"); // keys are file paths
            _sameLibraries(live, art, path, files[i]); // the linked libraries hold verification logic too
            _mask(art, path, live, local);
        }
        _check(keccak256(live) == keccak256(local), string.concat(file, ": bytecode differs from this build"), a);
    }

    /// Zeroes, in both codes, the compiler's metadata tail (CBOR; its length is the last two bytes). It hashes the source
    /// text, comments included, so a comment edit after a deploy changes it: only the executable code is compared.
    function _maskMetadata(bytes memory live, bytes memory local) internal pure {
        uint256 n = local.length;
        if (n < 2) return;
        uint256 len = (uint256(uint8(local[n - 2])) << 8) | uint8(local[n - 1]);
        if (len + 2 > n) return;
        for (uint256 k = n - len - 2; k < n; k++) {
            live[k] = 0;
            local[k] = 0;
        }
    }

    /// Each library linked into `live` (read from its first link position) has this build's code. Libraries link nothing.
    function _sameLibraries(bytes memory live, string memory art, string memory path, string memory sourcePath) internal {
        string[] memory libs = _keys(art, path);
        string memory file = _basename(sourcePath);
        for (uint256 i; i < libs.length; i++) {
            ImmutableRef[] memory refs = abi.decode(vm.parseJson(art, string.concat(path, ".", libs[i])), (ImmutableRef[]));
            uint160 at;
            for (uint256 k; k < 20; k++) at = (at << 8) | uint160(uint8(live[refs[0].start + k]));
            _same(address(at), file, libs[i]);
        }
    }

    function _basename(string memory path) internal pure returns (string memory) {
        bytes memory b = bytes(path);
        uint256 from;
        for (uint256 i; i < b.length; i++) if (b[i] == "/") from = i + 1;
        return _slice(path, from, b.length - from);
    }

    /// Zeroes, in both codes, every {start, length} range listed under each key of the object at `path`.
    function _mask(string memory art, string memory path, bytes memory live, bytes memory local) internal view {
        string[] memory ids = _keys(art, path);
        for (uint256 i; i < ids.length; i++) {
            ImmutableRef[] memory refs = abi.decode(vm.parseJson(art, string.concat(path, ".", ids[i])), (ImmutableRef[]));
            for (uint256 j; j < refs.length; j++) {
                for (uint256 k = refs[j].start; k < refs[j].start + refs[j].length; k++) {
                    live[k] = 0;
                    local[k] = 0;
                }
            }
        }
    }

    function _keys(string memory art, string memory path) internal view returns (string[] memory keys) {
        try vm.parseJsonKeys(art, path) returns (string[] memory k) {
            keys = k;
        } catch {} // an empty or absent object
    }

    function _slice(string memory s, uint256 from, uint256 length) internal pure returns (string memory) {
        bytes memory out = new bytes(length);
        for (uint256 i; i < length; i++) {
            out[i] = bytes(s)[from + i];
        }
        return string(out);
    }

    function _check(bool ok, string memory what, address where) internal {
        if (!ok) _fail(what, where);
    }

    function _fail(string memory what, address where) internal {
        failures++;
        console2.log(string.concat("FAIL: ", what, " @ ", vm.toString(where)));
    }
}

#!/usr/bin/env python3
"""HyperEVM builds of the V2 verifiers (run from the repo root after circuits_v2/gen-verifiers.sh; no toolchain needed).

HyperEVM prices the modexp precompile at ~41k gas a call (EIP-198; Elysium and Ethereum ~4.5k, EIP-2565), and a bb
UltraHonk verifier inverts field elements through modexp about 490 times per proof (ticket_clear_v2: 27.2M gas on
HyperEVM, more than a 30M big block takes with a settlement's writes). This makes, for each generated verifier,
contracts/src/v2/verifiers-h/<Name>H.sol: the same verifier with its inversions batched (Montgomery's trick: one
inversion for a whole group, three multiplications per element). It is the same field arithmetic in another order, so
it accepts exactly the proofs the generated verifier accepts; a zero denominator still reverts InvertOfZero.
The generated verifiers stay untouched (the live Elysium V2 runs them). Every pattern must match exactly once, so a new
bb version that changes the code fails here instead of producing a wrong verifier. The setup of each batch lives in a
FrLib helper, so the verifier's large functions gain no local variables (they sit at the stack limit).
"""
import pathlib
import re
import sys

SRC = pathlib.Path("contracts/src/v2/verifiers")
OUT = pathlib.Path("contracts/src/v2/verifiers-h")

HELPERS = """
    /// HyperEVM build: inverts every element of `values` in place with one modexp (Montgomery's trick). Reverts
    /// InvertOfZero if any element is zero, as `invert` does.
    function batchInvert(Fr[] memory values) internal view {
        uint256 n = values.length;
        if (n == 0) return;
        uint256[] memory prefix = new uint256[](n);
        uint256 acc = 1;
        for (uint256 i = 0; i < n; ++i) {
            uint256 v = Fr.unwrap(values[i]);
            require(v != 0, Errors.InvertOfZero());
            prefix[i] = acc;
            acc = mulmod(acc, v, MODULUS);
        }
        uint256 inv = Fr.unwrap(invert(Fr.wrap(acc)));
        for (uint256 i = n; i > 0; --i) {
            uint256 v = Fr.unwrap(values[i - 1]);
            values[i - 1] = Fr.wrap(mulmod(inv, prefix[i - 1], MODULUS));
            inv = mulmod(inv, v, MODULUS);
        }
    }

    /// HyperEVM build: 1 / (c_j (1 - u_j) + u_j) for every fold round j < n (Gemini).
    function foldInverses(Fr[] memory c, Fr[CONST_PROOF_SIZE_LOG_N] memory u, uint256 n) internal view returns (Fr[] memory r) {
        r = new Fr[](n);
        for (uint256 j = 0; j < n; ++j) {
            r[j] = c[j] * (Fr.wrap(1) - u[j]) + u[j];
        }
        batchInvert(r);
    }

    /// HyperEVM build: 1 / (z - p_(j+1)) and 1 / (z + p_(j+1)) for j < n, interleaved (Shplonk).
    function shplonkInverses(Fr z, Fr[] memory p, uint256 n) internal view returns (Fr[] memory r) {
        r = new Fr[](2 * n);
        for (uint256 j = 0; j < n; ++j) {
            r[2 * j] = z - p[j + 1];
            r[2 * j + 1] = z + p[j + 1];
        }
        batchInvert(r);
    }

    /// HyperEVM build: out[k] = 1 / (g^-k r - 1) for every k, g^-1 = `genInv` (the small-subgroup IPA).
    function subgroupInverses(Fr r, Fr genInv, Fr[SUBGROUP_LEN] memory out) internal view {
        Fr[] memory d = new Fr[](SUBGROUP_LEN);
        Fr power = Fr.wrap(1);
        for (uint256 k = 0; k < SUBGROUP_LEN; ++k) {
            d[k] = power * r - Fr.wrap(1);
            power = power * genInv;
        }
        batchInvert(d);
        for (uint256 k = 0; k < SUBGROUP_LEN; ++k) {
            out[k] = d[k];
        }
    }

    function pow(Fr base, uint256 v) internal view returns (Fr) {"""


def once(s: str, old: str, new: str, what: str) -> str:
    n = s.count(old)
    if n != 1:
        sys.exit(f"{what}: expected 1 match, found {n}")
    return s.replace(old, new)


def transform(s: str, name: str) -> str:
    logn = re.search(r"^uint256 constant CONST_PROOF_SIZE_LOG_N = (\d+);$", s, re.M)
    if not logn:
        sys.exit(f"{name}: CONST_PROOF_SIZE_LOG_N not found")
    sub = re.search(r"^uint256 constant SUBGROUP_SIZE = (\d+);$", s, re.M)
    helpers = HELPERS.replace("Fr[CONST_PROOF_SIZE_LOG_N] memory u", f"Fr[{logn.group(1)}] memory u")
    helpers = helpers.replace("SUBGROUP_LEN", sub.group(1) if sub else "1")
    s = once(s, "\n    function pow(Fr base, uint256 v) internal view returns (Fr) {", helpers, f"{name}: FrLib.pow")

    # sumcheck: a round's barycentric denominators, one inversion per round instead of one each
    m = re.search(r"        Fr\[(\w+)\] memory denominatorInverses;\n        for \(uint256 i = 0; i < \1; \+\+i\) \{\n            denominatorInverses\[i\] = FrLib\.invert\(BARYCENTRIC_LAGRANGE_DENOMINATORS\[i\] \* \(roundChallenge - Fr\.wrap\(i\)\)\);\n        \}\n", s)
    if not m or s.count("memory denominatorInverses;") != 1:
        sys.exit(f"{name}: sumcheck barycentric loop not found")
    L = m.group(1)
    s = s.replace(m.group(0), f"""        Fr[] memory denominatorInverses = new Fr[]({L});
        for (uint256 i = 0; i < {L}; ++i) {{
            denominatorInverses[i] = BARYCENTRIC_LAGRANGE_DENOMINATORS[i] * (roundChallenge - Fr.wrap(i));
        }}
        FrLib.batchInvert(denominatorInverses);
""")

    # Gemini folding: the round denominators do not depend on the accumulator; inverted together first
    s = once(s, """        Fr[] memory foldPosEvaluations = new Fr[](logSize);
        for (uint256 i = logSize; i > 0; --i) {""", """        Fr[] memory foldPosEvaluations = FrLib.foldInverses(geminiEvalChallengePowers, sumcheckUChallenges, logSize);
        for (uint256 i = logSize; i > 0; --i) {""", f"{name}: fold loop")
    # foldPosEvaluations holds the inverses until each is overwritten by its round's value (rounds run i = logSize..1
    # and round i reads and writes only index i - 1)
    s = once(s, "batchedEvalRoundAcc = batchedEvalRoundAcc * (challengePower * (ONE - u) + u).invert();",
             "batchedEvalRoundAcc = batchedEvalRoundAcc * foldPosEvaluations[i - 1];", f"{name}: fold inverse")

    # Shplonk: the ± r^(2^l) denominators of every fold round, inverted together before the loop
    s = once(s, """        // 1/(z - r^{2^i}) for i = 0, ..., logSize, dynamically updated
        Fr posInvertedDenominator;""", """        // HyperEVM build: 1/(z ∓ r^{2^(i+1)}) for every fold round, batch-inverted (FrLib.shplonkInverses)
        Fr[] shplonkInverses;
        // 1/(z - r^{2^i}) for i = 0, ..., logSize, dynamically updated
        Fr posInvertedDenominator;""", f"{name}: shplemini struct")
    s = once(s, """        for (uint256 i = 0; i < $LOG_N - 1; ++i) {
            bool dummy_round = i >= ($LOG_N - 1);
""", """        mem.shplonkInverses = FrLib.shplonkInverses(tp.shplonkZ, powers_of_evaluation_challenge, $LOG_N - 1);
        for (uint256 i = 0; i < $LOG_N - 1; ++i) {
            bool dummy_round = i >= ($LOG_N - 1);
""", f"{name}: shplonk loop")
    s = once(s, "mem.posInvertedDenominator = (tp.shplonkZ - powers_of_evaluation_challenge[i + 1]).invert();",
             "mem.posInvertedDenominator = mem.shplonkInverses[2 * i];", f"{name}: shplonk pos")
    s = once(s, "mem.negInvertedDenominator = (tp.shplonkZ + powers_of_evaluation_challenge[i + 1]).invert();",
             "mem.negInvertedDenominator = mem.shplonkInverses[2 * i + 1];", f"{name}: shplonk neg")

    # ZK verifiers: the small-subgroup IPA's denominators, inverted together (mem.rootPower is not read afterwards)
    old = """        mem.rootPower = one;
        mem.challengePolyEval = Fr.wrap(0);
        for (uint256 idx = 0; idx < SUBGROUP_SIZE; idx++) {
            mem.denominators[idx] = mem.rootPower * geminiR - one;
            mem.denominators[idx] = mem.denominators[idx].invert();
            mem.challengePolyEval = mem.challengePolyEval + mem.challengePolyLagrange[idx] * mem.denominators[idx];
            mem.rootPower = mem.rootPower * SUBGROUP_GENERATOR_INVERSE;
        }
"""
    if old in s:
        if s.count("rootPower") != 5:
            sys.exit(f"{name}: rootPower is used elsewhere")
        s = once(s, old, """        mem.challengePolyEval = Fr.wrap(0);
        FrLib.subgroupInverses(geminiR, SUBGROUP_GENERATOR_INVERSE, mem.denominators);
        for (uint256 idx = 0; idx < SUBGROUP_SIZE; idx++) {
            mem.challengePolyEval = mem.challengePolyEval + mem.challengePolyLagrange[idx] * mem.denominators[idx];
        }
""", f"{name}: subgroup loop")

    header = f"// HyperEVM build of {name}.sol, made by circuits_v2/hyper-verifiers.py: inversions batched. Do not edit.\n"
    return header + s


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    names = sys.argv[1:] or sorted(p.stem for p in SRC.glob("*Verifier.sol"))
    for name in names:
        s = (SRC / f"{name}.sol").read_text(encoding="utf8")
        (OUT / f"{name}H.sol").write_text(transform(s, name), encoding="utf8", newline="\n")
        print(f"{name}.sol -> verifiers-h/{name}H.sol")


if __name__ == "__main__":
    main()

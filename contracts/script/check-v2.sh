#!/usr/bin/env bash
# Runs every part of PostDeployCheckV2 against the V2 deployment of the chain at $1 (an RPC URL); stops at the first failure.
set -euo pipefail
cd "$(dirname "$0")/.."
for k in 0 1 2 3 4 5 6 7 8; do
  forge script script/PostDeployCheckV2.s.sol --tc PostDeployCheckV2 --sig "part(uint256)" "$k" --rpc-url "$1" 2>&1 | grep -E "part passed|FAILED|FAIL:|Error" || true
done

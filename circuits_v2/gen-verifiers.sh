#!/usr/bin/env bash
# V2 verifiers (run in WSL from circuits_v2/): compile, write the vk and the Solidity verifier of each V2 circuit.
# funds_floor (proof of funds) and statement_v2 (accountant statements) are verified off chain only: their vks are
# written below, with no Solidity verifier.
# Same toolchain of record as scripts/gen-verifiers.sh. Never hand-edit the generated verifiers.
set -euo pipefail
BB=${BB:-$HOME/.bb/bb}
NARGO=${NARGO:-$HOME/.nargo/bin/nargo}
# the toolchain of record (scripts/gen-verifiers.sh): verifiers built with anything else are refused
NARGO_VERSION="1.0.0-beta.22"
BB_VERSION="5.0.0-nightly.20260522"
nv=$("$NARGO" --version | sed -n 's/^nargo version = //p' | head -1)
[ "$nv" = "$NARGO_VERSION" ] || { echo "need nargo $NARGO_VERSION, got ${nv:-none} (noirup -v $NARGO_VERSION)"; exit 1; }
bv=$("$BB" --version | head -1 | tr -d "\r")
[ "$bv" = "$BB_VERSION" ] || { echo "need bb $BB_VERSION, got ${bv:-none} (bbup -v $BB_VERSION)"; exit 1; }
"$NARGO" compile --workspace --silence-warnings
OUT=../contracts/src/v2/verifiers
mkdir -p "$OUT"
for pair in deposit_v2:DepositV2 transact_v2:TransactV2 order_validity_v2:OrderValidityV2 auction_clear_v2:AuctionClearV2 reclaim_v2:ReclaimV2 ticket_order:TicketOrder ticket_clear_v2:TicketClearV2 ticket_reclaim:TicketReclaim ticket_claim:TicketClaim ticket_margin:TicketMargin square_order:SquareOrder square_clear:SquareClear square_reclaim:SquareReclaim spot_clear_h:SpotClearH outcome_order:OutcomeOrder outcome_cross:OutcomeCross outcome_reclaim:OutcomeReclaim outcome_claim:OutcomeClaim tier_claim:TierClaim; do
  p=${pair%%:*}
  n=${pair#*:}
  mkdir -p "target/$p"
  "$BB" write_vk -b "target/$p.json" -o "target/$p" -t evm >/dev/null
  "$BB" write_solidity_verifier -k "target/$p/vk" -o "$OUT/${n}Verifier.sol" -t evm >/dev/null
  sed -i -E 's/^pragma solidity [^;]+;/pragma solidity 0.8.28;/' "$OUT/${n}Verifier.sol"
  echo "$p -> ${n}Verifier.sol"
done
for p in funds_floor statement_v2; do mkdir -p "target/$p" && "$BB" write_vk -b "target/$p.json" -o "target/$p" -t evm >/dev/null && echo "$p -> vk (off chain)"; done

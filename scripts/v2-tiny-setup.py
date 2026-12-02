# python -I scripts/v2-tiny-setup.py [hype]: HyperCore setup for the tiny V2 mainnet run (docs/v2-tiny-mainnet.md), as
# the fresh deployer itself: moves `hype` HYPE (default 0.1) from its HyperCore spot balance to HyperEVM, then turns on big
# blocks for it (its deploy has 39 transactions over the 2M small-block limit). Reads V2_TINY_PRIVATE_KEY from
# ~/.luminary-mainnet/keys.env; prints nothing secret. Needs `pip install hyperliquid-python-sdk`.
# Untested until the address is funded: run it once, read its output, then check the HYPE balance on HyperEVM.
import sys
from pathlib import Path

from eth_account import Account
from hyperliquid.exchange import Exchange
from hyperliquid.info import Info
from hyperliquid.utils import constants

env = dict(l.split("=", 1) for l in (Path.home() / ".luminary-mainnet" / "keys.env").read_text().splitlines() if "=" in l and not l.startswith("#"))
wallet = Account.from_key(env["V2_TINY_PRIVATE_KEY"].strip())
amount = sys.argv[1] if len(sys.argv) > 1 else "0.1"
info = Info(constants.MAINNET_API_URL, skip_ws=True)
ex = Exchange(wallet, constants.MAINNET_API_URL)
print("deployer", wallet.address)

hype = next(t for t in info.spot_meta()["tokens"] if t["name"] == "HYPE")
held = next((b["total"] for b in info.spot_user_state(wallet.address)["balances"] if b["coin"] == "HYPE"), "0")
print("HyperCore spot HYPE:", held)
if float(held) >= float(amount):
    # a spot send to HYPE's system address lands it on HyperEVM as native HYPE
    print("to HyperEVM:", ex.spot_transfer(float(amount), "0x2222222222222222222222222222222222222222", f"HYPE:{hype['tokenId']}"))
print("big blocks:", ex.use_big_blocks(True))

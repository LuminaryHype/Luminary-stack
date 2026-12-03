// bun scripts/hypercore-big-blocks.ts <KEY_NAME> [on|off|status]: turns HyperEVM big blocks on or off for an address,
// as that address itself (the HyperCore action evmUserModify, signed the way hyperliquid-python-sdk's use_big_blocks
// signs it: msgpack of the action, the nonce and a vault flag, hashed into a phantom agent, EIP-712 under the
// "Exchange" domain). Big blocks hold 30M gas once a minute; small blocks 3M every second. The address must already
// exist on HyperCore (have received a HyperCore asset such as USDC). KEY_NAME is read from the mainnet keys file;
// nothing secret is printed. "status" only reads eth_usingBigBlocks.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { JsonRpcProvider, Wallet, concat, getBytes, keccak256, toBeHex } from "ethers";
import { Packr } from "msgpackr";

const [keyName, mode = "status"] = process.argv.slice(2);
if (!keyName || !["on", "off", "status"].includes(mode))
  throw new Error("usage: bun scripts/hypercore-big-blocks.ts <KEY_NAME> [on|off|status]");
const line = readFileSync(
  process.env["LUMINARY_KEYS"] ?? join(homedir(), ".luminary-mainnet", "keys.env"),
  "utf8",
)
  .split(/\r?\n/)
  .find((l) => l.startsWith(`${keyName}=`));
if (!line) throw new Error(`${keyName} is not in the keys file`);
const wallet = new Wallet(line.slice(keyName.length + 1).trim());
const evm = new JsonRpcProvider("https://rpc.hyperliquid.xyz/evm", 999, { staticNetwork: true });
const status = async () => (await evm.send("eth_usingBigBlocks", [wallet.address])) as boolean;
console.log(`${wallet.address}: big blocks ${(await status()) ? "on" : "off"}`);
if (mode === "status") process.exit(0);

// the L1 action and its signature (hyperliquid-python-sdk: action_hash, construct_phantom_agent, sign_l1_action)
const action = { type: "evmUserModify", usingBigBlocks: mode === "on" };
const nonce = Date.now();
const packed = new Packr({ useRecords: false, variableMapSize: true }).pack(action);
const hash = keccak256(concat([packed, toBeHex(nonce, 8), "0x00"])); // no vault address, no expiry
const sig = await wallet.signTypedData(
  {
    name: "Exchange",
    version: "1",
    chainId: 1337,
    verifyingContract: "0x0000000000000000000000000000000000000000",
  },
  {
    Agent: [
      { name: "source", type: "string" },
      { name: "connectionId", type: "bytes32" },
    ],
  },
  { source: "a", connectionId: hash }, // "a": mainnet
);
const { r, s, v } = (await import("ethers")).Signature.from(sig);
const res = await fetch("https://api.hyperliquid.xyz/exchange", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ action, nonce, signature: { r, s, v }, vaultAddress: null }),
});
console.log("HyperCore answered:", res.status, (await res.text()).slice(0, 200));
for (let i = 0; i < 10 && (await status()) !== (mode === "on"); i++)
  await new Promise((r) => setTimeout(r, 2000));
console.log(`${wallet.address}: big blocks ${(await status()) ? "on" : "off"}`);
void getBytes;

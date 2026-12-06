// bun scripts/perps-caps.ts [send]: lets BTC-PERP take an order on HyperEVM mainnet. ticket_order's smallest order is
// 0.001 of the asset (about $46 of BTC), above BTC's launch caps ($20) and what CoreDesk could hedge ($40 notional, 3x on
// its ~$15 of HyperCore margin). Raises BTC's order and net caps to 0.0012 BTC (a call three orders), and CoreDesk's
// limits to $75 notional at 5x (its most); slippage and confirm delay unchanged. Only these fields change. Without `send`
// it prints the plan; with `send` it also needs PERPS_CAPS=1 (the owner's go-ahead). Signed by the V2 deployer
// (V2_TINY_PRIVATE_KEY in the mainnet keys file; owner of the registry and the desk). Nothing secret is printed.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Contract, JsonRpcProvider, NonceManager, Wallet } from "ethers";
import { HYPEREVM } from "../src/shielded/v2/hyperevm";

const BTC = 201;
const ORDER = 1_200n; // micro-BTC: 0.001 (ticket_order's least) to 0.0012
const NOTIONAL = 75_000_000n; // micro-USD across the desk's HyperCore positions
const LEV_X10 = 50;

const M =
  "tuple(uint8 kind,uint8 refSource,address asset,address quote,address feed,uint32 coreIndex,uint88 unit,uint16 bandBps,uint32 maxAge,uint32 callInterval,uint16 maxLeverageX10,uint128 orderCap,uint128 callCap,uint128 netCap,uint8 minParticipants,bool listed)";
const rpc = new JsonRpcProvider(HYPEREVM.rpcUrl, 999, { staticNetwork: true });
const coreAddr = HYPEREVM.CoreDesk;
const regAbi = [
  `function market(uint32) view returns (${M})`,
  `function setMarket(uint32,${M})`,
  "function owner() view returns (address)",
];
const coreAbi = [
  "function slippageBps() view returns (uint16)",
  "function confirmDelay() view returns (uint64)",
  "function maxLeverageX10() view returns (uint16)",
  "function notionalCap() view returns (uint256)",
  "function owner() view returns (address)",
  "function setLimits(uint16,uint16,uint64,uint256)",
];
const reg = new Contract(HYPEREVM.MarketRegistry, regAbi, rpc);
const core = new Contract(coreAddr, coreAbi, rpc);
const cur = await reg.getFunction("market")(BTC);
const next = cur.toArray().map((v: unknown) => v);
next[11] = ORDER;
next[12] = ORDER * 3n;
next[13] = ORDER;
const [slip, delay, lev, notional] = await Promise.all(
  ["slippageBps", "confirmDelay", "maxLeverageX10", "notionalCap"].map((f) =>
    core.getFunction(f)(),
  ),
);
console.log(
  `BTC-PERP caps (micro-BTC): order ${cur.orderCap} -> ${ORDER}, call ${cur.callCap} -> ${ORDER * 3n}, net ${cur.netCap} -> ${ORDER}`,
);
console.log(
  `CoreDesk: notional $${Number(notional) / 1e6} -> $${Number(NOTIONAL) / 1e6}, leverage ${Number(lev) / 10}x -> ${LEV_X10 / 10}x (slippage ${slip} bps, delay ${delay}s kept)`,
);

if (process.argv[2] !== "send") process.exit(0);
if (process.env["PERPS_CAPS"] !== "1")
  throw new Error("set PERPS_CAPS=1 once the owner has approved the new caps");
const name = "V2_TINY_PRIVATE_KEY=";
const key = readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8")
  .split(/\r?\n/)
  .find((x) => x.startsWith(name))
  ?.slice(name.length)
  .trim();
if (!key) throw new Error("no deployer key");
const signer = new Wallet(key, rpc);
for (const c of [reg, core])
  if (String(await c.getFunction("owner")()).toLowerCase() !== signer.address.toLowerCase())
    throw new Error("the V2 deployer does not own every contract this changes");
const w = new NonceManager(signer);
const gas = { gasLimit: 1_000_000n };
await (
  await (reg.connect(w) as Contract).getFunction("setMarket")(BTC, next, gas)
).wait(1, 300_000);
console.log("BTC-PERP caps set");
await (
  await (core.connect(w) as Contract).getFunction("setLimits")(slip, LEV_X10, delay, NOTIONAL, gas)
).wait(1, 300_000);
console.log("CoreDesk limits set");

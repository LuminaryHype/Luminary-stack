// bun scripts/perps-eth-caps.ts [send]: lets ETH-PERP take a $10 ticket on HyperEVM mainnet. A $10 ticket at 2x is about
// 0.0137 ETH at $1,450, over ETH's launch order and net caps (0.012942 ETH). Raises both to 0.02 ETH (about $29 of size)
// and the call cap to 0.06; nothing else changes. CoreDesk's $75 notional cap across markets is kept: a hedge over it is
// refused and that call's orders are taken back. Without `send` it prints the plan; with `send` it also needs
// PERPS_ETH=1 (the owner's go-ahead). Signed by the V2 deployer (V2_TINY_PRIVATE_KEY in the mainnet keys file).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Contract, JsonRpcProvider, Wallet } from "ethers";
import { HYPEREVM } from "../src/shielded/v2/hyperevm";

const ETH = 202;
const CAP = 20_000n; // micro-ETH
const M =
  "tuple(uint8 kind,uint8 refSource,address asset,address quote,address feed,uint32 coreIndex,uint88 unit,uint16 bandBps,uint32 maxAge,uint32 callInterval,uint16 maxLeverageX10,uint128 orderCap,uint128 callCap,uint128 netCap,uint8 minParticipants,bool listed)";
const rpc = new JsonRpcProvider(HYPEREVM.rpcUrl, 999, { staticNetwork: true });
const reg = new Contract(
  HYPEREVM.MarketRegistry,
  [`function market(uint32) view returns (${M})`, `function setMarket(uint32,${M})`, "function owner() view returns (address)"],
  rpc,
);
const show = async () => {
  const m = await reg.getFunction("market")(ETH);
  return `order ${m.orderCap}, call ${m.callCap}, net ${m.netCap}`;
};
console.log(`ETH-PERP caps (micro-ETH): ${await show()} -> order ${CAP}, call ${CAP * 3n}, net ${CAP}`);

if (process.argv[2] !== "send") process.exit(0);
if (process.env["PERPS_ETH"] !== "1") throw new Error("set PERPS_ETH=1 once the owner has approved");
const name = "V2_TINY_PRIVATE_KEY=";
const key = readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8")
  .split(/\r?\n/)
  .find((x) => x.startsWith(name))
  ?.slice(name.length)
  .trim();
if (!key) throw new Error("no deployer key");
const signer = new Wallet(key, rpc);
if (String(await reg.getFunction("owner")()).toLowerCase() !== signer.address.toLowerCase())
  throw new Error("the V2 deployer does not own the registry");
const next = (await reg.getFunction("market")(ETH)).toArray();
next[11] = CAP;
next[12] = CAP * 3n;
next[13] = CAP;
await (await (reg.connect(signer) as Contract).getFunction("setMarket")(ETH, next, { gasLimit: 1_000_000n })).wait(1, 300_000);
console.log(`ETH-PERP caps now: ${await show()}`);
process.exit(0);

// bun scripts/perps-solo.ts [send]: lets a lone order fill on HyperEVM mainnet. BTC-PERP and ETH-PERP were listed
// needing two orders a call (scripts/list-perps.ts), so with one trader every call voided; the desk is already the
// other side of what does not cross, so one order is enough. Sets minParticipants to 1 on both; nothing else changes.
// Without `send` it prints the plan; with `send` it also needs PERPS_SOLO=1 (the owner's go-ahead). Signed by the V2
// deployer (V2_TINY_PRIVATE_KEY in the mainnet keys file; owner of the registry). Nothing secret is printed.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Contract, JsonRpcProvider, Wallet } from "ethers";
import { HYPEREVM } from "../src/shielded/v2/hyperevm";

const MARKETS = [201, 202];
const M =
  "tuple(uint8 kind,uint8 refSource,address asset,address quote,address feed,uint32 coreIndex,uint88 unit,uint16 bandBps,uint32 maxAge,uint32 callInterval,uint16 maxLeverageX10,uint128 orderCap,uint128 callCap,uint128 netCap,uint8 minParticipants,bool listed)";
const rpc = new JsonRpcProvider(HYPEREVM.rpcUrl, 999, { staticNetwork: true });
const reg = new Contract(
  HYPEREVM.MarketRegistry,
  [`function market(uint32) view returns (${M})`, `function setMarket(uint32,${M})`, "function owner() view returns (address)"],
  rpc,
);
const read = async (id: number) => Number((await reg.getFunction("market")(id)).minParticipants);
for (const id of MARKETS) console.log(`market ${id}: minParticipants ${await read(id)} -> 1`);

if (process.argv[2] !== "send") process.exit(0);
if (process.env["PERPS_SOLO"] !== "1") throw new Error("set PERPS_SOLO=1 once the owner has approved");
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
const w = reg.connect(signer) as Contract;
for (const id of MARKETS) {
  const next = (await reg.getFunction("market")(id)).toArray();
  next[14] = 1;
  await (await w.getFunction("setMarket")(id, next, { gasLimit: 1_000_000n })).wait(1, 300_000);
  console.log(`market ${id}: minParticipants now ${await read(id)}`);
}
process.exit(0);

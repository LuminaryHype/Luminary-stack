// bun scripts/stocks-local.ts: the dev server's Stocks tab on the local chain. After DeployV2Stocks.s.sol ran on anvil
// (its addresses in contracts/deployments/31337-v2.json), plays xyz:NVDA in the HyperCore simulation (read index 10002:
// oracle and mark $140, 3 size decimals; contracts/test/v2/CoreDesk.t.sol's MockPrecompile), lists it as market 203 on
// the stock desk's book (2x, a lone order fills, $0.70 grid) and schedules its next call, from anvil's dev account 0
// (the local owner and keeper). Local only.
import { readFileSync } from "node:fs";
import { AbiCoder, Contract, Interface, JsonRpcProvider, NonceManager, Wallet, ZeroAddress } from "ethers";

const D = JSON.parse(readFileSync("contracts/deployments/31337-v2.json", "utf8")) as Record<string, string>;
if (!D["StockTicketDesk"]) throw new Error("run DeployV2Stocks.s.sol on the local chain first");
const provider = new JsonRpcProvider("http://127.0.0.1:8545", 31337, { staticNetwork: true });
const w = new NonceManager(new Wallet("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", provider)); // anvil's dev account 0
const abi = AbiCoder.defaultAbiCoder();
const NVDA = 10_002;
const pre = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const code = (JSON.parse(readFileSync("contracts/out/CoreDesk.t.sol/MockPrecompile.json", "utf8")) as { deployedBytecode: { object: string } })
  .deployedBytecode.object;
const SIM = new Interface(["function set(bytes,bytes)"]);
const set = async (to: number, input: string, output: string) => {
  if ((await provider.getCode(pre(to))) !== code) await provider.send("anvil_setCode", [pre(to), code]);
  await (await w.sendTransaction({ to: pre(to), data: SIM.encodeFunctionData("set", [input, output]) })).wait();
};
for (const p of [0x806, 0x807]) await set(p, abi.encode(["uint32"], [NVDA]), abi.encode(["uint64"], [140_000])); // $140
await set(0x80a, abi.encode(["uint32"], [NVDA]), abi.encode(["tuple(string,uint32,uint8,uint8,bool)"], [["xyz:NVDA", 10, 3, 10, false]]));

const M =
  "tuple(uint8 kind,uint8 refSource,address asset,address quote,address feed,uint32 coreIndex,uint88 unit,uint16 bandBps,uint32 maxAge,uint32 callInterval,uint16 maxLeverageX10,uint128 orderCap,uint128 callCap,uint128 netCap,uint8 minParticipants,bool listed)";
const registry = new Contract(D["MarketRegistry"]!, [`function setMarket(uint32,${M})`], w);
// $50 an order, $100 a call, $50 of net at $140 (micro-NVDA), as scripts/list-stocks.ts
await (await registry.getFunction("setMarket")(203, [1, 1, ZeroAddress, D["usdc"], ZeroAddress, NVDA, 1, 100, 60, 900, 20, 357_142n, 714_285n, 357_142n, 1, true])).wait();
const book = new Contract(D["StockTicketBook"]!, ["function setStep(uint32,uint128,uint16)", "function stepOf(uint32) view returns (uint256)"], w);
if (BigInt(await book.getFunction("stepOf")(203)) === 0n) await (await book.getFunction("setStep")(203, 700_000n, 100)).wait();
const now = (await provider.getBlock("latest"))!.timestamp;
const at = (Math.floor((now + 60) / 900) + 1) * 900;
const tickets = new Contract(D["StockTicketDesk"]!, ["function schedule(uint32,uint64) returns (uint256)"], w);
await (await tickets.getFunction("schedule")(203, at)).wait();
console.log(`xyz:NVDA listed as market 203 on the local stock desk; next call at ${new Date(at * 1000).toISOString()}`);

// bun scripts/list-stocks.ts [list|fund]: tickets on stocks, on HyperEVM mainnet, after DeployV2Stocks.s.sol.
//   (no argument)  prints the plan and sends nothing.
//   list           lists the launch stock markets in the shared MarketRegistry and gives each its liquidation grid in the
//                  stock TicketBook: xyz:NVDA and xyz:TSLA (HyperCore's xyz dex, HIP-3), kind Perp priced and hedged on
//                  HyperCore through the stock CoreDesk, 2x at most, a lone order fills (minParticipants 1, as the crypto
//                  desk since perps-solo.ts), calls every 15 minutes. Caps are sized from today's prices: $50 an order
//                  (a $25 ticket at 2x), $100 a call, $50 of pooled net per market, under the stock CoreDesk's $100
//                  notional cap. Signed by the V2 deployer (V2_TINY_PRIVATE_KEY), owner of the registry and the book;
//                  needs STOCKS_LIST=1.
//   fund           the stock desk's margin: the USDC the owner sent to StockCoreDesk on HyperEVM goes to its HyperCore spot
//                  balance (toCore; the first credit pays HyperCore's 1 USDC new-account fee), then all of it to the xyz
//                  dex (moveMargin), each read back. Signed by the perps keeper (PERPS_KEEPER_KEY, CoreDesk's keeper);
//                  needs STOCKS_FUND=1.
// Market ids 203 (NVDA) and 204 (TSLA). Keys from the mainnet keys file; nothing secret is printed.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AbiCoder, Contract, NonceManager, Wallet, ZeroAddress, formatUnits } from "ethers";
import { HYPEREVM, rpcFor } from "../src/shielded/v2/hyperevm";

const LAUNCH = [
  { id: 203, coin: "NVDA", stepPct: 0.005 },
  { id: 204, coin: "TSLA", stepPct: 0.005 },
];
const XYZ = 1;
const ORDER_USD = 50;
const CALL_USD = 100;
const NET_USD = 50; // per market; both together stay under the stock CoreDesk's $100 notional cap ($34 of xyz margin at 3x)
const MM_BPS = 100;
const MAX_LEV_X10 = 20;
const CALL_INTERVAL = 900;
const M =
  "tuple(uint8 kind,uint8 refSource,address asset,address quote,address feed,uint32 coreIndex,uint88 unit,uint16 bandBps,uint32 maxAge,uint32 callInterval,uint16 maxLeverageX10,uint128 orderCap,uint128 callCap,uint128 netCap,uint8 minParticipants,bool listed)";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Hyperliquid info API's JSON
const info = async (body: object): Promise<any> =>
  (await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
const rpc = rpcFor(HYPEREVM.rpcUrl, 999); // paced: retries rate limits and "invalid block height"
const signer = (name: string) => {
  const key = readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8")
    .split(/\r?\n/)
    .find((x) => x.startsWith(`${name}=`))
    ?.slice(name.length + 1)
    .trim();
  if (!key) throw new Error(`${name} is not in the keys file`);
  return new NonceManager(new Wallet(key, rpc));
};
const gas = { gasLimit: 1_000_000n };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
if (!HYPEREVM.StockTicketDesk) throw new Error("the stock desk is not deployed yet: run DeployV2Stocks.s.sol and fill the Stock* addresses in src/shielded/v2/hyperevm.ts");

const [meta, mids] = await Promise.all([info({ type: "meta", dex: "xyz" }), info({ type: "allMids", dex: "xyz" })]);
const plan = LAUNCH.map((l) => {
  const i = meta.universe.findIndex((u: { name: string }) => u.name === `xyz:${l.coin}`);
  if (i < 0) throw new Error(`xyz:${l.coin} is not listed on HyperCore`);
  if (meta.universe[i].onlyIsolated) throw new Error(`xyz:${l.coin} is isolated-only: the desk trades cross`);
  const coreIndex = XYZ * 10_000 + i; // as the precompiles read it (10002 = xyz:NVDA)
  const px = Number(mids[`xyz:${l.coin}`]);
  const micro = (usd: number) => BigInt(Math.floor((usd / px) * 1e6)); // asset micro-units worth `usd`
  const market = [1, 1, ZeroAddress, HYPEREVM.usdc, ZeroAddress, coreIndex, 1, 100, 60, CALL_INTERVAL, MAX_LEV_X10, micro(ORDER_USD), micro(CALL_USD), micro(NET_USD), 1, true];
  const step = BigInt(Math.round(px * l.stepPct * 100)) * 10_000n; // micro-USD, about 0.5% of the price, to the cent
  return { ...l, coreIndex, px, market, step };
});
for (const p of plan)
  console.log(
    `xyz:${p.coin} as market ${p.id}: HyperCore ${p.coreIndex} (orders 1${String(p.coreIndex).padStart(5, "0")}) at $${p.px}; order cap ${p.market[11]}, call cap ${p.market[12]}, net cap ${p.market[13]} micro-${p.coin}; 2x; a lone order fills; grid step $${Number(p.step) / 1e6}, 1% maintenance`,
  );

const step = process.argv[2];
if (step === "list") {
  if (process.env["STOCKS_LIST"] !== "1") throw new Error("listing stocks opens them: set STOCKS_LIST=1 once the owner has approved it");
  const w = signer("V2_TINY_PRIVATE_KEY");
  const registry = new Contract(HYPEREVM.MarketRegistry, [`function setMarket(uint32,${M})`], w);
  const book = new Contract(HYPEREVM.StockTicketBook, ["function setStep(uint32,uint128,uint16)", "function stepOf(uint32) view returns (uint256)"], w);
  for (const p of plan) {
    await (await registry.getFunction("setMarket")(p.id, p.market, gas)).wait(1, 300_000);
    if (BigInt(await book.getFunction("stepOf")(p.id)) === 0n) await (await book.getFunction("setStep")(p.id, p.step, MM_BPS, gas)).wait(1, 300_000);
    console.log(`listed xyz:${p.coin} (market ${p.id})`);
  }
} else if (step === "fund") {
  if (process.env["STOCKS_FUND"] !== "1") throw new Error("funding moves the desk's USDC: set STOCKS_FUND=1");
  const w = signer("PERPS_KEEPER_KEY");
  const desk = new Contract(HYPEREVM.StockCoreDesk, ["function toCore(uint256)", "function moveMargin(int256)"], w);
  const usdc = new Contract(HYPEREVM.usdc, ["function balanceOf(address) view returns (uint256)"], rpc);
  const abi = AbiCoder.defaultAbiCoder();
  const spot = async () =>
    BigInt(abi.decode(["uint64"], await rpc.call({ to: "0x0000000000000000000000000000000000000801", data: abi.encode(["address", "uint64"], [HYPEREVM.StockCoreDesk, 0]) }))[0]);
  const margin = async () =>
    BigInt(abi.decode(["int64"], (await rpc.call({ to: "0x000000000000000000000000000000000000080F", data: abi.encode(["uint32", "address"], [XYZ, HYPEREVM.StockCoreDesk]) })).slice(0, 66))[0]);
  const onEvm = (await usdc.getFunction("balanceOf")(HYPEREVM.StockCoreDesk)) as bigint;
  if (onEvm > 0n) {
    const before = await spot();
    await (await desk.getFunction("toCore")(onEvm, gas)).wait(1, 300_000);
    for (let i = 0; i < 30 && (await spot()) === before; i++) await sleep(3000);
    console.log(`toCore ${formatUnits(onEvm, 6)} USDC: spot now ${formatUnits(await spot(), 8)}`);
  }
  const free = (await spot()) / 100n; // 8-decimal wei -> micro-USD
  if (free === 0n) throw new Error("nothing on the desk's spot balance: send USDC to StockCoreDesk on HyperEVM first");
  const m0 = await margin();
  await (await desk.getFunction("moveMargin")(free, gas)).wait(1, 300_000);
  for (let i = 0; i < 30 && (await margin()) === m0; i++) await sleep(3000);
  console.log(`moveMargin ${formatUnits(free, 6)}: xyz margin now $${formatUnits(await margin(), 6)}`);
} else if (step) {
  throw new Error("usage: bun scripts/list-stocks.ts [list|fund]");
}

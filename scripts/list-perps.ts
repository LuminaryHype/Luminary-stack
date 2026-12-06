// bun scripts/list-perps.ts [send]: V2 private perps, stage P7 (launch), on HyperEVM mainnet. Lists the launch markets
// in the MarketRegistry and gives each its liquidation grid in the TicketBook: BTC and ETH margin perps (kind Perp,
// priced and hedged on HyperCore), 2x at most, about $20 an order and $60 a call (lowered at launch to keep the owner's
// float small), a pooled net capped under CoreDesk's notional cap, 1% maintenance, calls every 15 minutes with at least two orders (a call with one order would show it).
// BTC's caps were raised after launch (scripts/perps-caps.ts): running this again would put them back below BTC's smallest order.
// Both markets were set to fill a lone order after launch (minParticipants 1, scripts/perps-solo.ts): this lists them at 2.
// ETH's caps were raised after launch to 0.02 ETH (scripts/perps-eth-caps.ts) so it takes a $10 ticket: this lists it lower.
// Caps are in asset micro-units, so they are sized from HyperCore's current mid prices. Without `send` it prints the
// plan and sends nothing; with `send` it also needs PERPS_LIST=1 (the owner's go-ahead). Signed by the V2 deployer
// (V2_TINY_PRIVATE_KEY in the mainnet keys file; owner of the registry and the book). Nothing secret is printed.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Contract, JsonRpcProvider, NonceManager, Wallet, ZeroAddress } from "ethers";
import { HYPEREVM } from "../src/shielded/v2/hyperevm";

const LAUNCH = [
  { id: 201, coin: "BTC", stepPct: 0.005 },
  { id: 202, coin: "ETH", stepPct: 0.005 },
];
const ORDER_USD = 20;
const CALL_USD = 60;
const NET_USD = 20; // per market; both together stay under CoreDesk's $40 notional cap, which the ~$15 hedge margin on HyperCore covers at 3x
const MM_BPS = 100;
const MAX_LEV_X10 = 20;
const CALL_INTERVAL = 900;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Hyperliquid info API's JSON
const info = async (body: object): Promise<any> =>
  await (
    await fetch("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  ).json();
const [meta, mids] = await Promise.all([info({ type: "meta" }), info({ type: "allMids" })]);
const M =
  "tuple(uint8 kind,uint8 refSource,address asset,address quote,address feed,uint32 coreIndex,uint88 unit,uint16 bandBps,uint32 maxAge,uint32 callInterval,uint16 maxLeverageX10,uint128 orderCap,uint128 callCap,uint128 netCap,uint8 minParticipants,bool listed)";

const plan = LAUNCH.map((l) => {
  const coreIndex = meta.universe.findIndex((u: { name: string }) => u.name === l.coin);
  if (coreIndex < 0) throw new Error(`${l.coin} is not a HyperCore perp`);
  const px = Number(mids[l.coin]);
  const micro = (usd: number) => BigInt(Math.floor((usd / px) * 1e6)); // asset micro-units worth `usd`
  const market = [
    1,
    1,
    ZeroAddress,
    HYPEREVM.usdc,
    ZeroAddress,
    coreIndex,
    1,
    100,
    60,
    CALL_INTERVAL,
    MAX_LEV_X10,
    micro(ORDER_USD),
    micro(CALL_USD),
    micro(NET_USD),
    2,
    true,
  ];
  const step = BigInt(Math.round(px * l.stepPct)) * 1_000_000n; // micro-USD, about 0.5% of the price
  return { ...l, coreIndex, px, market, step };
});
for (const p of plan)
  console.log(
    `${p.coin}-PERP as market ${p.id}: HyperCore ${p.coreIndex} at $${p.px}; order cap ${p.market[11]}, call cap ${p.market[12]}, net cap ${p.market[13]} micro-${p.coin}; 2x; grid step $${Number(p.step) / 1e6}, 1% maintenance`,
  );

if (process.argv[2] !== "send") process.exit(0);
if (process.env["PERPS_LIST"] !== "1")
  throw new Error("listing perps is the launch: set PERPS_LIST=1 once the owner has approved it");
const name = "V2_TINY_PRIVATE_KEY=";
const key = readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8")
  .split(/\r?\n/)
  .find((x) => x.startsWith(name))
  ?.slice(name.length)
  .trim();
if (!key) throw new Error("no deployer key");
const rpc = new JsonRpcProvider(HYPEREVM.rpcUrl, 999, { staticNetwork: true });
const w = new NonceManager(new Wallet(key, rpc));
const registry = new Contract(HYPEREVM.MarketRegistry, [`function setMarket(uint32,${M})`], w);
const book = new Contract(
  HYPEREVM.TicketBook,
  ["function setStep(uint32,uint128,uint16)", "function stepOf(uint32) view returns (uint256)"],
  w,
);
const desk = new Contract(HYPEREVM.TicketDesk, ["function setMinMargin(uint128)"], w);
const gas = { gasLimit: 1_000_000n };
for (const p of plan) {
  await (await registry.getFunction("setMarket")(p.id, p.market, gas)).wait(1, 300_000);
  if (BigInt(await book.getFunction("stepOf")(p.id)) === 0n)
    await (await book.getFunction("setStep")(p.id, p.step, MM_BPS, gas)).wait(1, 300_000);
  console.log(`listed ${p.coin}-PERP (market ${p.id})`);
}
await (await desk.getFunction("setMinMargin")(5_000_000n, gas)).wait(1, 300_000); // $5 of margin at least
console.log("min margin $5");

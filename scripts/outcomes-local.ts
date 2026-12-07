// bun scripts/outcomes-local.ts: the dev server's /v2/outcomes on the local chain. After DeployV2.s.sol ran on anvil (and
// `forge build`, for the HyperCore simulation), lists a fresh HIP-4 outcome market on the OutcomeDesk (outcome 5915 in
// the simulation), schedules its next call an hour ahead, and gives the page's dev wallet (anvil account 3) a $50 margin
// note on PoolV2H to buy with. Local only; nothing settles the call (scripts/outcome.check.ts runs the keeper).
import { readFileSync } from "node:fs";
import { Contract, HDNodeWallet, Interface, JsonRpcProvider, Mnemonic, ZeroAddress } from "ethers";
import { KEY_MESSAGE, keysFromSignature } from "../src/shielded/crypto";
import { appendQueued } from "../src/shielded/v2/keeper";
import { NOTE_KIND } from "../src/shielded/v2/notes";
import { V2LiveAccount } from "../src/shielded/v2/account";
import { OUTCOMES, scheduleOutcomeCall } from "../src/shielded/v2/outcomeKeeper";
import { perpsLocal } from "./perps-local";

const L = await perpsLocal();
const D = JSON.parse(readFileSync("contracts/deployments/31337-v2.json", "utf8")) as Record<string, string>;
const DESK = D.OutcomeDesk!;
const MKT = 1_000 + ((await L.now()) % 50_000);
const OUTCOME = 5915;
const at = (a: string) => "0x" + a.slice(2).padStart(40, "0");
const OWNER = new Interface([
  "function setOutcome(uint32,uint32,uint64,uint16)",
  "function setCoreTokens(uint32,uint64,uint64)",
  "function setMarket(uint32,tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))",
]);
await L.send(D.MarketRegistry!, OWNER.encodeFunctionData("setMarket", [MKT, [4, 1, at("0x0dd5"), L.USDC, ZeroAddress, 0, 1, 100, 60, 300, 0, 0, 0, 0, 2, true]]));
if (!(await new Contract(DESK, OUTCOMES, L.provider).getFunction("outcomes")(MKT)).set)
  await L.send(DESK, OWNER.encodeFunctionData("setOutcome", [MKT, OUTCOME, 100_000n, 14]));
await L.send(DESK, OWNER.encodeFunctionData("setCoreTokens", [MKT, 100_000_000n + 10n * BigInt(OUTCOME), 100_000_001n + 10n * BigInt(OUTCOME)]));
const id = await scheduleOutcomeCall({ rpcUrl: "http://127.0.0.1:8545", desk: DESK, send: L.send } as never, MKT, (await L.now()) + 3_600);

// the page's dev wallet: anvil account 3, its account unlocked with the same signature the page asks for
const rpc = new JsonRpcProvider("http://127.0.0.1:8545", 31337, { staticNetwork: true });
const w = HDNodeWallet.fromMnemonic(Mnemonic.fromPhrase("test test test test test test test test test test test junk"), "m/44'/60'/0'/0/3").connect(rpc);
await L.send(L.USDC, new Interface(["function transfer(address,uint256) returns (bool)"]).encodeFunctionData("transfer", [w.address, 50_000_000n]));
const acct = new V2LiveAccount(keysFromSignature(await w.signMessage(KEY_MESSAGE)), w.address, {
  rpcUrl: "http://127.0.0.1:8545", chainId: 31337, pool: L.POOL, fromBlock: 0, prove: L.prove,
  operatorViewPub: L.operator.viewPub, operatorPqPub: L.operatorPq,
  send: async (to, data, value = 0n) => (await (await w.sendTransaction({ to, data, value })).wait())!.hash,
});
await acct.deposit(BigInt(L.USDC), 50_000_000n, BigInt(NOTE_KIND.Margin));
await appendQueued(L.tree);
console.log(`outcomes-local: market ${MKT} listed (outcome ${OUTCOME}), call ${id} in an hour, $50 margin for ${w.address}`);

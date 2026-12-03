// bun scripts/keeper-v2.ts [rpc] [--every 300]: the V2 keeper, unattended. Every few seconds one pass: append what is
// queued, pin calls whose time has come, settle pinned ones (open the sealed orders with the operator key, clear, prove
// the shards with bb natively in WSL, settle, seal each fill back to its owner).
//   Elysium (99901): the V2 deployer (V2_TINY_PRIVATE_KEY in the mainnet keys file) is the scheduler; one call of every
//   listed market is kept collecting, each at the next full hour; the operator's sealing key derives from the deployer's
//   signature of a dedicated message (chain, pool) and its public half is written into deployments/99901-v2.json (the app seals orders to it).
//   Local chain (31337): anvil's dev accounts (scheduler 0, operator 2); --every N keeps a call of market 1 collecting,
//   one every N seconds, and the mock feed gets a fresh price before a pin.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Contract, HDNodeWallet, JsonRpcProvider, Mnemonic, NonceManager, Wallet } from "ethers";
import { proveShards } from "../circuits_v2/prove-shards";
import { KEY_MESSAGE, keysFromSignature } from "../src/shielded/crypto";
import { prove } from "../src/shielded/prove";
import { ready } from "../src/shielded/protocol";
import { resetLogs, scheduleCall, tick } from "../src/shielded/v2/keeper";
import { pqKeys } from "../src/shielded/v2/pq";

await ready();
const RPC = process.argv.find((a) => a.startsWith("http")) ?? "http://127.0.0.1:8545";
const every = Number(process.argv[process.argv.indexOf("--every") + 1]) || 0;
const provider = new JsonRpcProvider(RPC, undefined, { pollingInterval: 1_000, staticNetwork: true });
const chainId = Number((await provider.getNetwork()).chainId);
if (chainId !== 31337 && chainId !== 99901) throw new Error("the local chain or Elysium (99901) only");
const LOCAL = chainId === 31337;
const MANIFEST = `contracts/deployments/${chainId}-v2.json`;
const D = JSON.parse(readFileSync(MANIFEST, "utf8")) as Record<string, string>;
const POOL = D.PoolV2 ?? D.PoolV2H!;

let signer: Wallet | HDNodeWallet;
let operator: ReturnType<typeof keysFromSignature>;
if (LOCAL) {
  const ANVIL = Mnemonic.fromPhrase("test test test test test test test test test test test junk");
  signer = HDNodeWallet.fromMnemonic(ANVIL, "m/44'/60'/0'/0/0").connect(provider);
  operator = keysFromSignature(await HDNodeWallet.fromMnemonic(ANVIL, "m/44'/60'/0'/0/2").signMessage(KEY_MESSAGE));
  writeFileSync(`contracts/deployments/${chainId}-v2-operator.json`, JSON.stringify({ viewPub: operator.viewPub, pqPub: pqKeys(operator.viewPriv).publicKey }, null, 2) + "\n");
} else {
  const env = Object.fromEntries(
    readFileSync(process.env.LUMINARY_KEYS ?? join(homedir(), ".luminary-mainnet", "keys.env"), "utf8")
      .split(/\r?\n/)
      .filter((l) => l.includes("=") && !l.startsWith("#"))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
  );
  signer = new Wallet(env.V2_TINY_PRIVATE_KEY!, provider);
  // the sealing key gets its own, domain-separated message: never the user-facing account message
  operator = keysFromSignature(await signer.signMessage(`Luminary V2 operator sealing key
chain ${chainId}
pool ${POOL.toLowerCase()}`));
  const operatorPqPub = pqKeys(operator.viewPriv).publicKey; // orders are sealed post-quantum to it (pq.ts)
  if (D.operatorViewPub !== operator.viewPub || D.operatorPqPub !== operatorPqPub) {
    writeFileSync(MANIFEST, JSON.stringify({ ...D, operatorViewPub: operator.viewPub, operatorPqPub }, null, 2) + "\n");
    console.log("operator sealing key written into", MANIFEST, "(commit it: the app reads it)");
  }
}
const scheduler = new NonceManager(signer);

const circuits: Record<string, unknown> = {};
const send = async (to: string, data: string) => {
  const r = await (await scheduler.sendTransaction({ to, data })).wait(1, 180_000); // a receipt that never comes ends the pass
  if (r?.status !== 1) throw new Error("reverted");
  return r.hash;
};
const k = {
  rpcUrl: RPC,
  pool: POOL,
  fromBlock: LOCAL ? 0 : Number(D.deployBlock ?? 15_761_903),
  since: 0,
  send,
  prove: async (circuit: string, inputs: Record<string, unknown>) => {
    const path = circuit === "tree_update" ? "circuits/target/tree_update.json" : `circuits_v2/target/${circuit}.json`;
    circuits[path] ??= JSON.parse(readFileSync(path, "utf8"));
    return (await prove(circuits[path] as Parameters<typeof prove>[0], inputs as Parameters<typeof prove>[1], 8)).proof;
  },
};
const CALL = "tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint64 refUsd, uint64 quoteUsd, uint16 bandBps, uint16 feeBps, uint16 live, uint16 maxOrders, bool settled, bool voided, address asset, address quote)";
const pool = new Contract(POOL, ["function callCount() view returns (uint256)", `function calls(uint256) view returns (${CALL})`], provider);
const MARKET = "tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed)";
const registry = new Contract(D.MarketRegistry!, [`function market(uint32) view returns (${MARKET})`], provider);
const MARKETS = LOCAL ? [1] : [1, 2, 3, 4];

console.log(`keeper (v2) on chain ${chainId}, pool ${POOL}, scheduler ${await signer.getAddress()}; operator view key ${operator.viewPub.slice(0, 14)}…`);
// a pass that hangs (an RPC that never answers, a machine waking from sleep) is abandoned after this long
const PASS_LIMIT_MS = 10 * 60_000;
const withLimit = <T,>(p: Promise<T>) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`pass took over ${PASS_LIMIT_MS / 60_000} min: abandoned`)), PASS_LIMIT_MS))]);

for (;;) {
  try {
    await withLimit(pass());
  } catch (e) {
    console.error(`  ${new Date().toISOString()} pass failed:`, (e as Error).message.split(/\r?\n/)[0]!.slice(0, 200));
    scheduler.reset(); // re-read the nonce: a failed send may have left it out of step
    resetLogs(); // and the chain: the next pass reads its logs afresh
  }
  await new Promise((r) => setTimeout(r, LOCAL ? 5_000 : 15_000));
}

/** One pass: schedule what is missing, then append, pin and settle (keeper.ts `tick`). */
async function pass() {
    const now = (await provider.getBlock("latest"))!.timestamp;
    const count = Number(await pool.getFunction("callCount")());
    const collecting = new Set<number>();
    let due = false;
    let firstOpen = count;
    for (let id = k.since; id < count; id++) {
      const c = await pool.getFunction("calls")(id);
      if (!c.settled && !c.voided) firstOpen = Math.min(firstOpen, id);
      if (c.pinnedAt === 0n && !c.voided) Number(c.callTime) > now ? collecting.add(Number(c.market)) : (due = true);
    }
    k.since = firstOpen; // calls before it are finished: later passes skip them
    for (const id of MARKETS) {
      if (collecting.has(id)) continue;
      if (LOCAL) {
        if (every) console.log(`  scheduled call ${await scheduleCall(k, id, now + every)} at +${every} s`);
        continue;
      }
      const m = await registry.getFunction("market")(id);
      if (!m.listed) continue; // closed markets take no calls
      const at = (Math.floor(now / 3600) + 1) * 3600 + (now % 3600 > 3540 ? 3600 : 0); // the next full hour, at least a minute away
      console.log(`  market ${id}: scheduled call ${await scheduleCall(k, id, at)} at ${new Date(at * 1000).toISOString()}`);
    }
    if (LOCAL && due) {
      const m = await registry.getFunction("market")(1);
      const feed = new Contract(m.feed, ["function push(int256)", "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)"], scheduler);
      await (await feed.getFunction("push")((await feed.getFunction("latestRoundData")())[1])).wait(); // a fresh mock price
    }
    const r = await tick(k, operator, proveShards);
    if (r.appended || r.pinned.length || r.settled.length) console.log(`  appended ${r.appended}, pinned [${r.pinned}], settled [${r.settled}]`);
}

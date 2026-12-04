// bun scripts/lane-keeper.ts [once]: the V2 lane attester (stage P4), on the operator's machine. Every 30 s, both ways
// between Elysium (deployments/99901-v2.json LaneDeskE, once deployed) and HyperEVM (LaneDeskH): every new LaneOut
// toward the other desk is rebuilt from its transaction, checked against its hash, signed and attested there once
// (src/shielded/v2/laneKeeper.ts). Completing a lane is the receiving account's step. The attester key is
// LANE_ATTESTER_KEY, else the keys file's entry of that name, else the V2 operator's (V2_TINY_PRIVATE_KEY, the
// attester both desks were deployed with). Nothing secret is printed.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { JsonRpcProvider, NonceManager, Wallet } from "ethers";
import { HYPEREVM } from "../src/shielded/v2/hyperevm";
import { attestPass, type Side } from "../src/shielded/v2/laneKeeper";

const E = JSON.parse(readFileSync("contracts/deployments/99901-v2.json", "utf8")) as Record<
  string,
  string
>;
if (!E["LaneDeskE"]) {
  console.log("no Elysium lane desk yet (contracts/script/DeployLaneE.s.sol): nothing to attest");
  process.exit(0);
}
const keys = (() => {
  try {
    return readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8").split(/\r?\n/);
  } catch {
    return [];
  }
})();
const pick = (n: string) =>
  process.env[n]?.trim() ||
  keys
    .find((l) => l.startsWith(n + "="))
    ?.slice(n.length + 1)
    .trim();
const key = pick("LANE_ATTESTER_KEY") ?? pick("V2_TINY_PRIVATE_KEY");
if (!key) throw new Error("no attester key");
const rpcE = new JsonRpcProvider(
  process.env["ELYSIUM_RPC"] ?? "https://rpc.elysium.kinetiq.xyz",
  99901,
  { staticNetwork: true },
);
const rpcH = new JsonRpcProvider(process.env["HYPEREVM_RPC"] ?? HYPEREVM.rpcUrl, 999, {
  staticNetwork: true,
});
const attester = new Wallet(key);
const senderOn = (rpc: JsonRpcProvider) => {
  const w = new NonceManager(attester.connect(rpc));
  return async (to: string, data: string) => {
    const r = await (await w.sendTransaction({ to, data })).wait(1, 180_000);
    if (r?.status !== 1) throw new Error("attest reverted");
    return r.hash;
  };
};
const e: Side = { rpc: rpcE, chainId: 99901n, desk: E["LaneDeskE"]! };
const h: Side = { rpc: rpcH, chainId: 999n, desk: HYPEREVM.LaneDeskH };
const sendE = senderOn(rpcE);
const sendH = senderOn(rpcH);
let fromE = Number(process.env["LANE_FROM_E"] ?? (await rpcE.getBlockNumber()) - 50_000);
let fromH = Number(process.env["LANE_FROM_H"] ?? HYPEREVM.deployBlock);
console.log(`lane attester ${attester.address}: Elysium ${e.desk} <-> HyperEVM ${h.desk}`);
for (;;) {
  try {
    const a = await attestPass(e, h, attester, sendH, fromE);
    const b = await attestPass(h, e, attester, sendE, fromH);
    for (const x of [...a.done, ...b.done])
      console.log(
        new Date().toISOString(),
        `attested lane ${x.lane.id} (${x.lane.srcChain} -> ${x.lane.destChain}, ${x.lane.amount} of ${x.lane.destAsset}): ${x.tx}`,
      );
    fromE = Math.max(fromE, a.head - 100); // a small overlap: status makes a repeat a no-op
    fromH = Math.max(fromH, b.head - 100);
  } catch (err) {
    console.error(
      new Date().toISOString(),
      "lane pass failed:",
      String((err as Error).message).slice(0, 200),
    );
  }
  if (process.argv[2] === "once") break;
  await new Promise((r) => setTimeout(r, 30_000));
}

// bun scripts/perps-operator-keys.ts: the public halves of the perps keeper's operator sealing keys (view key and
// ML-KEM key), derived exactly as scripts/ticket-keeper.ts derives them from PERPS_KEEPER_KEY (env or the mainnet keys
// file). The app seals ticket orders to these, so they go into src/shielded/v2/hyperevm.ts (and the manifest). Only
// public keys are printed.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import { keysFromSignature } from "../src/shielded/crypto";
import { ready } from "../src/shielded/protocol";
import { HYPEREVM } from "../src/shielded/v2/hyperevm";
import { pqKeys } from "../src/shielded/v2/pq";

const key =
  process.env["PERPS_KEEPER_KEY"] ??
  readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith("PERPS_KEEPER_KEY="))
    ?.slice("PERPS_KEEPER_KEY=".length)
    .trim();
if (!key) throw new Error("PERPS_KEEPER_KEY not found");
await ready();
const w = new Wallet(key);
const operator = keysFromSignature(
  await w.signMessage(`Luminary V2 operator sealing key
chain ${HYPEREVM.chainId}
pool ${HYPEREVM.PoolV2H.toLowerCase()}`),
);
console.log(
  JSON.stringify({
    keeper: w.address,
    operatorViewPub: operator.viewPub,
    operatorPqPub: pqKeys(operator.viewPriv).publicKey,
  }),
);

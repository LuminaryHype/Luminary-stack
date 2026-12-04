// bun scripts/perps-operator-keys.check.ts: an order sealed the way the perps page seals it (to HYPEREVM's operator keys)
// opens with the keys the perps keeper derives from PERPS_KEEPER_KEY, and not with the Elysium spot operator's keys.
// Needs the mainnet keys file (owner's machine); nothing secret is printed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import { keysFromSignature } from "../src/shielded/crypto";
import { ready } from "../src/shielded/protocol";
import { HYPEREVM } from "../src/shielded/v2/hyperevm";
import { openAny, pqKeys, sealPQ } from "../src/shielded/v2/pq";

await ready();
const keys = readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8").split(/\r?\n/);
const val = (n: string) =>
  keys
    .find((l) => l.startsWith(`${n}=`))!
    .slice(n.length + 1)
    .trim();
const opOf = async (key: string, chain: number, pool: string) =>
  keysFromSignature(
    await new Wallet(key).signMessage(
      `Luminary V2 operator sealing key\nchain ${chain}\npool ${pool.toLowerCase()}`,
    ),
  );

const keeper = await opOf(val("PERPS_KEEPER_KEY"), HYPEREVM.chainId, HYPEREVM.PoolV2H);
assert.equal(keeper.viewPub, HYPEREVM.operatorViewPub, "the app's view key is the keeper's");
assert.equal(
  pqKeys(keeper.viewPriv).publicKey,
  HYPEREVM.operatorPqPub,
  "the app's ML-KEM key is the keeper's",
);

const sealed = await sealPQ(HYPEREVM.operatorViewPub, HYPEREVM.operatorPqPub, '{"order":"test"}');
assert.equal(
  await openAny(sealed, { viewPriv: keeper.viewPriv, pqSecret: pqKeys(keeper.viewPriv).secretKey }),
  '{"order":"test"}',
  "the keeper opens it",
);

const E = JSON.parse(
  readFileSync(new URL("../contracts/deployments/99901-v2.json", import.meta.url), "utf8"),
);
const spot = await opOf(val("V2_TINY_PRIVATE_KEY"), 99901, E.PoolV2);
assert.notEqual(
  spot.viewPub,
  HYPEREVM.operatorViewPub,
  "the spot operator's key is a different one",
);
assert.equal(
  await openAny(sealed, { viewPriv: spot.viewPriv, pqSecret: pqKeys(spot.viewPriv).secretKey }),
  null,
  "the spot operator cannot open it",
);
console.log(
  "perps-operator-keys.check: ok (orders sealed to the keeper's keys, opened by the keeper only)",
);

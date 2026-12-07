// bun src/shielded/v2/hyperevm.check.ts: every HyperEVM address the app, relayer and keepers trust equals the deployment
// manifest's entry of the same name, so replacing a desk cannot leave a retired one trusted off-chain. The manifest is
// private (not in the public mirror): there the check has nothing to compare and says so.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { HYPEREVM } from "./hyperevm";

const path = new URL("../../../contracts/deployments/999-v2.json", import.meta.url);
if (!existsSync(path)) {
  console.log("hyperevm.check: no manifest here (public mirror), skipped");
} else {
  const m = JSON.parse(readFileSync(path, "utf8")) as Record<string, string | number>;
  let n = 0;
  for (const [k, v] of Object.entries(HYPEREVM)) {
    if (k === "rpcUrl" || String(v) === "") continue; // not deployed yet: an empty entry trusts nothing
    assert.ok(k in m, `${k} is not in the manifest`);
    assert.equal(
      String(v).toLowerCase(),
      String(m[k]).toLowerCase(),
      `${k} differs from the manifest`,
    );
    n++;
  }
  console.log(`hyperevm.check: ok (${n} entries match deployments/999-v2.json)`);
}

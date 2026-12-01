// bun src/server/luminary/votes.check.ts: what makes a signed vote acceptable (before any chain or database read)
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import { PROPOSALS, voteMessage } from "@/lib/proposals";
import { checkVote } from "./votes";

const p = PROPOSALS[0]!;
const now = Date.parse(p.opens) + 60_000;
const w = Wallet.createRandom();
const issued = new Date(now - 30_000).toISOString();
const signed = async (over: Record<string, unknown> = {}, signer = w) => {
  const v = { proposal: p.id, choice: p.options[0], wallet: w.address, issued, ...over };
  return { ...v, signature: await signer.signMessage(voteMessage(v as never)) };
};
const rejects = async (v: unknown, msg: RegExp, at = now) => assert.throws(() => checkVote(v as never, at), msg);

const ok = checkVote(await signed(), now);
assert.equal(ok.wallet, w.address);
assert.equal(ok.choice, p.options[0]);
assert.equal(checkVote(await signed({ wallet: w.address.toLowerCase() }), now).wallet, w.address, "a lowercase address is the same wallet");

await rejects(await signed({ proposal: "nope" }), /Unknown proposal/);
await rejects(await signed({ choice: "Something else" }), /offered choices/);
await rejects(await signed(), /not open/, Date.parse(p.closes) + 1);
await rejects(await signed(), /not open/, Date.parse(p.opens) - 1);
await rejects(await signed({ issued: new Date(now - 11 * 60_000).toISOString() }), /expired/);
await rejects(await signed({}, Wallet.createRandom()), /does not match/);
// a signature for one choice cannot be replayed for another
const other = await signed();
await rejects({ ...other, choice: p.options[1] }, /does not match/);
await rejects({ ...(await signed()), signature: "0x1234" }, /does not match/);
console.log("votes.check: ok");

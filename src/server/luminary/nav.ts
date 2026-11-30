// Price marks (every 5 minutes, from the nav job): the dashboard's reference prices, read from the Chainlink feeds on
// HyperEVM that PriceRelay carries to Elysium for AuctionPool's pins (prices.ts). Nothing is pushed anywhere: the
// operator only carries Chainlink's rounds across; it cannot set the reference.
import { Contract } from "ethers";
import { MARKETS, QUOTE } from "@/lib/luminary-config";
import { relayProvider } from "./chain";
import { rpc } from "./db";
import { FEED_ABI, deployment } from "./pool/contract";
import { RELAY_ABI } from "./prices";

/** Every 5 minutes: records each feed's latest answer (micro-USD) as a mark for the dashboard. */
export async function watchPrices() {
  // PriceRelay reads the markets' feeds, then USDC's (contracts/script/Markets.sol)
  const sources = (await new Contract(deployment().PriceRelay, RELAY_ABI, relayProvider()).getFunction("feeds")()) as string[];
  const feeds = Object.fromEntries([...MARKETS, QUOTE.symbol].map((symbol, i) => [symbol, sources[i]!]));
  const marks: { symbol: string; usd: string; source: string }[] = [];
  const errors: string[] = [];
  await Promise.all(
    Object.entries(feeds).map(async ([symbol, address]) => {
      try {
        const [, answer] = (await new Contract(address, FEED_ABI, relayProvider()).getFunction("latestRoundData")()) as [bigint, bigint, bigint, bigint, bigint];
        if (answer <= 0n) throw new Error("non-positive answer");
        marks.push({ symbol, usd: String(answer / 100n), source: "chainlink" }); // 8 dp → micro-USD
      } catch (e) {
        errors.push(`${symbol}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
      }
    }),
  );
  await rpc("lum_marks_put", { p_rows: marks, p_nav: null });
  return { marks: marks.length, ...(errors.length ? { error: errors.join("; ") } : {}) };
}

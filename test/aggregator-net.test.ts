import assert from "node:assert/strict";
import test from "node:test";
import { chooseQuote, raceProviderQuotes } from "../src/aggregators/race.js";
import { lifiQuote, resetProviderGuards, withNet } from "../src/aggregators/shared.js";
import { gasCeilingUsd } from "../src/chains.js";
import { loadConfig } from "../src/config.js";

const reference = { spentUsd: 10, priceUsd: 1, decimals: 2 };
const plain = { buyAmount: "1000", priceImpactPct: 0, feeUsd: 0 };

test("the race subtracts provider gas or the chain estimate before comparing outputs", async () => {
  resetProviderGuards();
  const config = loadConfig({ ZEROX_API_KEY: "fixture" });
  const hop = { sellAddress: "a", buyAddress: "b", chain: { kind: "evm" as const, chainId: 8453 }, sellAmount: "1000" };
  const winner = await raceProviderQuotes(config, hop, reference, async (input) => {
    if (String(input).includes("/routes")) return Response.json({ data: { routeSummary: { amountOut: "1010", gasUsd: "1", routerAddress: "router" } } });
    return Response.json({ buyAmount: "1000" });
  });
  assert.equal(winner.provider, "zeroex");
  assert.equal(winner.netOutputUsd, 10 - gasCeilingUsd("base"));
});

test("LI.FI net deducts gas once and skips fees already included in the quote", () => {
  const body = { estimate: { toAmount: "1000", feeCosts: [{ amountUSD: "1", included: true }, { amountUSD: "0.5" }], gasCosts: [{ amountUSD: "0.25" }] } };
  const quote = withNet(lifiQuote(loadConfig({}), body, reference, 8453), reference, "base");
  assert.deepEqual([quote.feeUsd, quote.gasUsd, quote.netOutputUsd], [0.5, 0.25, 9.25]);
});

test("missing references preserve gas without inventing a USD return", () => {
  const unpriced = withNet(plain, null, "base", 0.5);
  assert.equal(unpriced.gasUsd, 0.5);
  assert.equal(unpriced.netOutputUsd, undefined);
  const priced = withNet({ ...plain, priceImpactPct: 0.1 }, reference, "base", 0.25);
  assert.equal(chooseQuote([unpriced, priced]), priced);
  const cheaper = withNet(plain, null, "base", 0.25);
  assert.equal(chooseQuote([unpriced, cheaper]), cheaper);
});

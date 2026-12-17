import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Hex } from "viem";
import { independentFloor } from "../src/signing-policy/market-observation.js";
import { outputTerms, verified } from "../src/signing-policy/output-review.js";

test("captured route output must meet a fresh independent floor for the exact debit and pair", () => {
  const { quotes } = JSON.parse(readFileSync("signer/vectors/lifi-quotes.json", "utf8"));
  assert.ok(quotes.length);
  for (const row of quotes) {
    const terms = outputTerms(row.chainId, BigInt(row.value), row.data as Hex);
    assert.ok(terms);
    const { market, minimum } = terms;
    const observed = quotes.length;
    const quote = { market, observed, required: minimum };
    assert.ok(verified(market, minimum, quote, observed, observed));
    assert.ok(!verified(market, minimum, { ...quote, required: minimum + 1n }, observed, observed));
    assert.ok(!verified({ ...market, debit: market.debit + 1n }, minimum, quote, observed, observed));
    assert.ok(!verified({ ...market, chain: market.chain + 1 }, minimum, quote, observed, observed));
    assert.ok(!verified(market, minimum, quote, observed - 1, observed));
    assert.ok(!verified(market, minimum, quote, observed * 3, observed));
  }
});

test("the archived LI.FI cohort requires independent output on every market", () => {
  const { quotes } = JSON.parse(readFileSync("signer/vectors/lifi-quotes.json", "utf8"));
  const cohort = JSON.parse(readFileSync("signer/vectors/lifi-review.json", "utf8"));
  assert.deepEqual(quotes.map(({ tool, chainId }: { tool: string; chainId: number }) => [tool, chainId]), cohort);
  const now = cohort.length;
  for (const row of quotes) {
    const terms = outputTerms(row.chainId, BigInt(row.value), row.data as Hex);
    assert.ok(terms);
    const { market } = terms;
    const feeds = [market.sold, market.bought].map((token, i) => ({
      token, chain: market.chain, proxy: "0x" + String(i + 1).repeat(40), units: 0, decimals: 0, heartbeat: now,
    }));
    const rounds = feeds.map(({ chain, proxy, decimals }) => ({
      chain, proxy, decimals, provider: "chainlink-usd", updatedAt: now, answer: String(now),
      roundId: String(now), answeredInRound: String(now),
    }));
    const env = { WHALE_LIFI_FEEDS: JSON.stringify(feeds), WHALE_LIFI_ROUNDS: JSON.stringify(rounds) };
    assert.ok(independentFloor(market, market.debit, now, env));
    assert.ok(!independentFloor(market, 0n, now, env));
    assert.ok(!independentFloor(market, market.debit - 1n, now, env));
    assert.ok(!independentFloor(market, market.debit, now * 2 + 1, env));
    assert.ok(!independentFloor(market, market.debit, now, {}));
  }
});

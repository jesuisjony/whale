import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Hex } from "viem";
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

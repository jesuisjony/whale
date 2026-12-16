import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { independentFloor, marketFloor, type Feed, type Round } from "../src/signing-policy/market-observation.js";
import { verified } from "../src/signing-policy/output-review.js";

const address = (digit: string) => "0x" + digit.repeat(40);
const market = { chain: 1, sold: address("1"), bought: address("2"), debit: 10n ** 8n };
const sold: Feed = { chain: 1, token: market.sold, units: 8, proxy: address("3"), decimals: 8, heartbeat: 60 };
const bought: Feed = { ...sold, token: market.bought, units: 18, proxy: address("4"), decimals: 6 };
const feeds = [sold, bought] as const;
const input: Round = { chain: 1, proxy: sold.proxy, provider: "chainlink-usd", decimals: 8,
  answer: 100000000n, roundId: 2n, answeredInRound: 2n, updatedAt: 40 };
const output: Round = { ...input, proxy: bought.proxy, decimals: 6, answer: 3000000n, updatedAt: 99 };

test("mixed scales round upward once and the older leg determines freshness", () => {
  const quote = marketFloor(market, feeds, [input, output], 100);
  assert.ok(quote);
  assert.equal(quote.required, 333333333333333334n);
  assert.equal(quote.observed, 40);
  assert.ok(verified(market, quote.required, quote, 100, 60));
  assert.ok(!verified(market, quote.required - 1n, quote, 100, 60));
  assert.equal(marketFloor(market, feeds, [input, output], 101), null);
});

test("recorded Hyperliquid oracle values replay through synthetic round envelopes", () => {
  const [meta, rows] = JSON.parse(readFileSync("test/fixtures/hyperliquid/meta-and-asset-ctxs.json", "utf8"));
  assert.equal(meta.universe[0].name, "BTC");
  assert.equal(meta.universe[1].name, "ETH");
  const scaled = (value: string, places: number) => {
    const [whole, fraction = ""] = value.split(".");
    return BigInt(whole + fraction.padEnd(places, "0"));
  };
  const quote = marketFloor(market, feeds, [
    { ...input, answer: scaled(rows[0].oraclePx, 8) },
    { ...output, answer: scaled(rows[1].oraclePx, 6) },
  ], 100);
  assert.equal(quote?.required, 35333211424391693430n);
});

test("outage or invalid observations on either side never select another price", () => {
  for (const change of [{ provider: "coingecko" }, { chain: 10 }, { proxy: address("5") },
    { decimals: 9 }, { updatedAt: 101 }, { updatedAt: 39 }, { updatedAt: 0 }, { updatedAt: NaN },
    { answer: 0n }, { answer: -1n }, { answer: 2n ** 255n }, { answeredInRound: 1n }, { roundId: 0n }]) {
    assert.equal(marketFloor(market, feeds, [{ ...input, ...change }, output], 100), null);
    assert.equal(marketFloor(market, feeds, [input, { ...output, ...change }], 100), null);
  }
  assert.equal(marketFloor(market, feeds, [null, output], 100), null);
  assert.equal(marketFloor(market, feeds, [input, null], 100), null);
  assert.equal(marketFloor({ ...market, sold: address("6") }, feeds, [input, output], 100), null);
  assert.equal(marketFloor(market, [{ ...sold, units: -1 }, bought], [input, output], 100), null);
  assert.equal(marketFloor(market, feeds, [{ ...input, answer: 2n ** 200n }, output], 100), null);
});

test("signer requires an unambiguous independent environment snapshot", () => {
  const encode = (rows: unknown) => JSON.stringify(rows, (_, n) => typeof n === "bigint" ? String(n) : n);
  const env = { WHALE_LIFI_FEEDS: encode(feeds), WHALE_LIFI_ROUNDS: encode([input, output]) };
  const now = input.updatedAt + sold.heartbeat;
  const floor = marketFloor(market, feeds, [input, output], now)!.required;
  assert.ok(independentFloor(market, floor, now, env));
  assert.ok(!independentFloor(market, floor - 1n, now, env));
  assert.ok(!independentFloor(market, floor, now + 1, env));
  assert.ok(!independentFloor(market, floor, now, {}));
  assert.ok(!independentFloor(market, floor, now, { ...env, WHALE_LIFI_FEEDS: encode([...feeds, sold]) }));
  assert.ok(!independentFloor(market, floor, now, { ...env, WHALE_LIFI_ROUNDS: encode([input, output, input]) }));
});

import assert from "node:assert/strict";
import test from "node:test";
import { assertLiveEdges, loadConfig } from "../src/config.js";
import { assertHyperliquidSigning } from "../src/signing-policy/hypercore.js";
import { spendJournal } from "../src/spend.js";

const order = { type: "order", orders: [{ a: 1, b: true, p: "1750", s: "0.006", r: false, t: { limit: { tif: "Ioc" } } }], grouping: "na" };

test("MAX_USD_PER_TRADE and DAILY_USD_CAP have no default and take only a positive number", () => {
  const config = loadConfig({});
  assert.deepEqual([config.maxUsdPerTrade, config.dailyUsdCap], [null, null]);
  assert.deepEqual([loadConfig({ MAX_USD_PER_TRADE: "12.5", DAILY_USD_CAP: "40" }).maxUsdPerTrade, loadConfig({ DAILY_USD_CAP: "40" }).dailyUsdCap], [12.5, 40]);
  for (const raw of ["0", "-1", "abc", "Infinity"]) {
    assert.throws(() => loadConfig({ MAX_USD_PER_TRADE: raw }), /^Error: MAX_USD_PER_TRADE must be a positive number of USD$/, raw);
    assert.throws(() => loadConfig({ DAILY_USD_CAP: raw }), /^Error: DAILY_USD_CAP must be a positive number of USD$/, raw);
  }
});

test("live boot passes with every cap unset and WHALE_BROADCAST still defaults off", () => {
  assert.equal(loadConfig({}).live, false);
  const live = { WHALE_BROADCAST: "true", ZEROX_API_KEY: "k", ZEROX_SETTLER_ALLOWLIST_JSON: JSON.stringify({ 1: ["0x5555555555555555555555555555555555555555"] }), KYBERSWAP_CLIENT_ID: "mine" };
  assert.doesNotThrow(() => assertLiveEdges(loadConfig(live), live));
});

test("with no daily cap the spend journal reserves without a limit, and a set cap refuses past it", async () => {
  assert.equal(await spendJournal(null, { dailyUsdCap: null }, () => "2026-12-03").reserve("k", 1_000_000_000), "reserved");
  const capped = spendJournal(null, { dailyUsdCap: 40 }, () => "2026-12-03");
  assert.equal(await capped.reserve("a", 30), "reserved");
  assert.equal(await capped.reserve("b", 11), "cap");
});

test("the HyperCore signing policy signs an order with MAX_USD_PER_TRADE and MAX_PERP_LEVERAGE unset, and refuses past a set cap", () => {
  assert.doesNotThrow(() => assertHyperliquidSigning(order, { maxLeverage: null, maxOrderUsd: null, sellLimits: {} }));
  assert.doesNotThrow(() => assertHyperliquidSigning({ type: "updateLeverage", asset: 1, isCross: false, leverage: 40 } as { type: string }, { maxLeverage: null, maxOrderUsd: null, sellLimits: {} }));
  assert.throws(() => assertHyperliquidSigning(order, { maxLeverage: 3, maxOrderUsd: 5, sellLimits: {} }), /^Error: hypercore: order notional 10.5 USD exceeds the 5 USD signing policy$/);
  assert.doesNotThrow(() => assertHyperliquidSigning(order, { maxLeverage: 3, maxOrderUsd: 20, sellLimits: {} }));
});

import assert from "node:assert/strict";
import test from "node:test";
import { swapIntent, type Asset } from "../src/commands.js";
import type { ExecutorDeps } from "../src/executor.js";
import { quotePlan, sizedLive } from "../src/executor/quotes.js";
import { fundingAssets } from "../src/portfolio.js";
import { pickRoute } from "../src/routing.js";
import { loadEnvConfig } from "../src/config.js";
import { findToken, parseFindToken } from "../src/find-token.js";
import { resolvePairs } from "../src/pairs.js";

const config = loadEnvConfig({});
const contract = { address: "0x1111111111111111111111111111111111111111", symbol: "TEST" };
const other = { address: "0x2222222222222222222222222222222222222222", symbol: "TEST" };
const usdc = { address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", symbol: "USDC" };
const lookalike = { address: "0x3333333333333333333333333333333333333333", symbol: "USDC" };
const weth = { address: "0x4200000000000000000000000000000000000006", symbol: "WETH" };

function pair(pairAddress: string, baseToken: typeof contract, quoteToken: typeof contract, usd: number) {
  return { pairAddress, baseToken, quoteToken, chainId: "base", dexId: "dex", liquidity: { usd }, priceUsd: "8", priceNative: "4" };
}

test("the deepest pool is independent of quote eligibility and only belongs to the requested contract", async () => {
  const rows = [
    pair("stable", contract, usdc, 100),
    pair("wrapped", weth, contract, 200),
    pair("other", contract, lookalike, 300),
    pair("unrelated", other, usdc, 400),
    { ...pair("wrong-chain", contract, usdc, 500), chainId: "ethereum" },
    pair("empty", contract, usdc, 0),
    pair("invalid", contract, { ...usdc, address: "bad" }, 600),
    null,
  ];
  const map = await resolvePairs(config, "base", contract.address, async () => Response.json(rows));
  assert.equal(map.top?.poolAddress, "other");
  assert.deepEqual(map.pools.map((pool) => [pool.baseAddress, pool.quoteAddress, pool.priceUsd, pool.quotePriceUsd]), [
    [contract.address, lookalike.address, 8, 2],
    [contract.address, weth.address, 2, 8],
    [contract.address, usdc.address, 8, 2],
  ]);
});

test("find_token keeps ambiguous contracts separate when one pool lookup fails", async () => {
  const request = parseFindToken({ chainKey: "base", symbol: "TEST", includePools: true });
  const result = await findToken(config, request, async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/tokens")) return Response.json({ tokens: { 8453: [contract, other].map((row) => ({ ...row, decimals: 18 })) } });
    if (path.endsWith("/" + contract.address)) return Response.json([pair("stable", contract, usdc, 100)]);
    return new Response(null, { status: 503 });
  });
  assert.equal(result.ambiguous, true);
  assert.equal(result.matches[0]?.pairMap?.top?.quoteAddress, usdc.address);
  assert.deepEqual(result.matches[1]?.pairMap, { top: null, pools: [] });
});

test("automatic funding compares contracts independently and leaves the native reserve intact", async () => {
  const buy: Asset = { ...contract, chainKey: "base", chain: { kind: "evm", chainId: 8453 }, decimals: 18 };
  const quoteAssets = { base: [usdc, lookalike, weth].map((asset) => ({ ...asset, decimals: asset === weth ? 18 : 6 })) };
  const assets = fundingAssets(buy, quoteAssets);
  const intent = swapIntent({ kind: "swap", mode: "live", sell: "auto", buy, idempotencyKey: "funding", notionalUsd: 1, slippageBps: 100 }, 1, assets);
  const rows = [pair("deep", contract, weth, 200), pair("shallow", contract, usdc, 100)];
  intent.token.pairMap = await resolvePairs(config, "base", buy.address, async () => Response.json(rows));
  const attempted = new Set<string>();
  const deps: ExecutorDeps = {
    config: { ...config, quoteAssets },
    mode: "live",
    spentTodayUsd: 0,
    markPrice: async () => null,
    send: async () => assert.fail("quotes only"),
    priceOf: () => 1,
    readBalance: async (holding) => holding.native ? 1000999999999999999n : holding.address === weth.address ? 0n : 1000000n,
    quoteHop: async ({ sellAddress, buyAddress, sellAmount }) => {
      attempted.add(sellAddress);
      if (buyAddress === weth.address) throw new Error("pool unavailable");
      const viaStable = buyAddress === usdc.address;
      return { priceImpactPct: 0.1, feeUsd: 0, buyAmount: viaStable ? "2000000" : "1", netOutputUsd: sellAmount === "2000000" ? 3 : 1 };
    },
  };
  const sized = await sizedLive(intent, intent.token, deps);
  assert.ok(typeof sized !== "string");
  const { quotes } = await quotePlan(sized.intent, sized.token, deps);
  assert.deepEqual(attempted, new Set([usdc.address, lookalike.address]));
  assert.equal(new Set(quotes.map((quote) => quote.planId)).size, 3);
  const winner = pickRoute(quotes, 100);
  assert.ok(winner.kind !== "none");
  assert.deepEqual(winner.legs?.map((leg) => leg.sellAddress), [lookalike.address, usdc.address]);
});

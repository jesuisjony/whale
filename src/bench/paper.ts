import { setImmediate } from "node:timers/promises";
import { createBinanceFuturesClient, parseBinancePerp, runBinancePerp, type MarkPriceInfo, type SymbolFilters } from "../binance-futures/index.js";
import { run, type Asset } from "../commands.js";
import type { RouteQuote } from "../domain.js";
import { SELL_USDC, WETH_BASE } from "./offline-core.js";
import type { BenchmarkTask } from "./runner.js";
import type { PaperPath, PaperSample } from "./stats.js";

const observedAtMs = 1000;

const observationMs = 1000;

const filters: SymbolFilters = {
  symbol: "SOLUSDT", status: "TRADING", contractType: "PERPETUAL", pricePrecision: 3, quantityPrecision: 2,
  tickSize: "0.01", minPrice: "0.01", maxPrice: "100000", stepSize: "0.1", minQty: "0.1", maxQty: "10000",
  marketStepSize: "0.1", marketMinQty: "0.1", marketMaxQty: "5000", minNotional: 5,
};

const mark: MarkPriceInfo = {
  symbol: filters.symbol, markPrice: 100.5, indexPrice: null, lastFundingRate: null, nextFundingTime: null, time: 880,
};

async function lee(markPrice: () => Promise<MarkPriceInfo>) {
  const request = parseBinancePerp({ action: "order", mode: "paper", symbol: filters.symbol, side: "BUY", type: "MARKET", quantity: "1" });
  const client = createBinanceFuturesClient({ fetchImpl: async () => { throw new Error("unexpected Binance request"); } });
  return runBinancePerp(request, {
    client: { ...client, symbolFilters: async () => filters, markPrice },
    live: false, killSwitch: false, maxUsdPerTrade: null, maxLeverage: null, maxSlippageBps: 300,
  });
}

function replay<T>(
  strategy: PaperPath["strategy"],
  records: readonly { value: T; time: number | null }[],
  dispatch: (quote: () => Promise<T>) => Promise<unknown>,
): BenchmarkTask[] {
  const encoded = records.map((record) => JSON.stringify(record));
  const decode = (raw: string): typeof records[number] => JSON.parse(raw);
  return (["cold", "warm"] as const).map((phase) => {
    const cache = phase === "warm" ? encoded.map(decode) : null;
    return {
      id: `paper:${strategy}:${phase}`,
      paper: { strategy, phase },
      category: "paper", mode: "offline", surface: "core",
      defaultIterations: 100, defaultWarmup: 5,
      async run(iteration): Promise<PaperSample> {
        const index = Math.abs(iteration) % records.length;
        const queued = performance.now();
        await setImmediate();
        const queueMs = performance.now() - queued;
        let quoteMs = 0;
        let quoteAgeMs: number | null = null;
        let unpriced = false;
        const result = await dispatch(async () => {
          const started = performance.now();
          const record = cache ? cache[index]! : decode(encoded[index]!);
          quoteMs = performance.now() - started;
          unpriced = record.value === null;
          quoteAgeMs = record.time === null ? null : observedAtMs - record.time;
          return record.value;
        });
        const timings = { queueMs, quoteMs, quoteAgeMs };
        if (result && typeof result === "object" && "status" in result) {
          if (result.status === "paper_fill") return { ...timings, outcome: "fill" };
          if (result.status === "skipped") {
            return { ...timings, outcome: unpriced ? "unpriced" : "skip" };
          }
        }
        return { ...timings, outcome: "failure" };
      },
    };
  });
}

function swaps(strategy: "fomo" | "ichiro", sell: Asset, buy: Asset, provider: string, buyAmount: string, time: number) {
  const value: RouteQuote = {
    planId: provider, kind: "aggregator", hops: [`${sell.symbol}->${buy.symbol}`], priceImpactPct: 0.08,
    feeUsd: 0.05, buyAmount, provider, signable: true, chainKey: sell.chainKey,
  };
  const priced = { value, time };
  return replay<RouteQuote | null>(strategy, [priced, priced, priced, { value: null, time: null }], (quote) => run(
    { kind: "swap", mode: "paper", idempotencyKey: `bench-${strategy}`, sell, buy, sellAmount: "10000000", slippageBps: 50 },
    { quote, swapLimits: { enabledChainKeys: new Set([sell.chainKey]), maxSlippageBps: 300, executionReserveBps: 0 } },
  ));
}

export function paperTasks(): BenchmarkTask[] {
  const solana = { chain: { kind: "solana" }, chainKey: "solana" } as const;
  return [
    ...replay("lee", [{ value: mark, time: mark.time }], lee),
    ...swaps("fomo",
      { ...solana, address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC", decimals: 6 },
      { ...solana, address: "So11111111111111111111111111111111111111112", symbol: "WSOL", decimals: 9 },
      "jupiter", "99500000", 820),
    ...swaps("ichiro", SELL_USDC, { ...SELL_USDC, address: WETH_BASE, symbol: "WETH", decimals: 18 }, "zeroex", "4995000000000000", 760),
  ];
}

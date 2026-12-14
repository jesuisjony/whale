import { coversSell, fundedSellUnits } from "./swap-sizing.js";
import { holdingFitsChain } from "./balances.js";
import { addressKey, quoteAssetOf, type QuoteAsset, type QuoteAssets } from "./chains.js";
import type { Holding, Hop, PairMap, Pool, PricedRoute, RoutePlan, RouteQuote } from "./domain.js";

export function spendableAmount(holding: Holding, minNativeReserve: number): number {
  if (!holding.native) return holding.amount;
  return Math.max(0, holding.amount - minNativeReserve);
}

export function sellBaseUnits(human: number, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18 || !(human > 0)) return "0";
  const scaled = human.toFixed(decimals);
  if (scaled.startsWith("-") || scaled.includes("e") || scaled.includes("E")) return "0";
  const [whole, frac = ""] = scaled.split(".");
  if (whole === undefined) return "0";
  return BigInt(`${whole}${frac}`).toString();
}

function fundedAmount(holding: Holding, minNativeReserve: number, notionalUsd: number): string | null {
  if (!Number.isFinite(holding.amount) || holding.amount <= 0 || holding.usd <= 0) return null;
  const price = holding.usd / holding.amount;
  if (holding.decimals === undefined) return spendableAmount(holding, minNativeReserve) * price >= notionalUsd ? "0" : null;
  const amount = fundedSellUnits(notionalUsd, price, holding.decimals);
  if (amount === "0") return null;
  const balance = holding.raw === undefined ? holding.amount : BigInt(holding.raw);
  return coversSell(balance, holding.native ? minNativeReserve : 0, holding.decimals, amount) ? amount : null;
}

function hop(holding: Holding, sellAmount: string, buySymbol: string, buyAddress: string): Hop {
  const decimals = holding.decimals;
  return {
    sellSymbol: holding.symbol.toUpperCase(),
    sellAddress: holding.address,
    buySymbol: buySymbol.toUpperCase(),
    buyAddress,
    sellAmount,
    ...(typeof decimals === "number" ? { sellDecimals: decimals } : {}),
  };
}

function allowedQuotes(pairMap: PairMap, quoteAssets: QuoteAssets, tokenAddress: string, chainKey?: string) {
  const quotes = new Map<string, { pool: Pool; asset: QuoteAsset }>();
  for (const pool of pairMap.pools) {
    if (chainKey && pool.chainKey !== chainKey) continue;
    const token = addressKey(pool.chainKey, tokenAddress);
    const quote = addressKey(pool.chainKey, pool.quoteAddress);
    if (addressKey(pool.chainKey, pool.baseAddress) !== token || quote === token || !(pool.liquidityUsd > 0)) continue;
    const asset = quoteAssetOf(quoteAssets, pool.chainKey, pool.quoteAddress);
    if (asset && !quotes.has(quote)) quotes.set(quote, { pool, asset });
  }
  return quotes;
}

export function planRoutes(input: {
  tokenSymbol: string;
  tokenAddress: string;
  pairMap: PairMap;
  holdings: readonly Holding[];
  minNativeReserve: number;
  notionalUsd: number;
  sellAmount?: string;
  quoteAssets: QuoteAssets;
  chainKey?: string;
}): RoutePlan[] {
  const plans: RoutePlan[] = [];
  const quotes = allowedQuotes(input.pairMap, input.quoteAssets, input.tokenAddress, input.chainKey);
  const ids = new Set<string>();
  function planId(id: string, addresses: string): string {
    if (ids.has(id)) return `${id}:${addresses}`;
    ids.add(id);
    return id;
  }
  for (const holding of input.holdings) {
    if (input.chainKey && holding.native && !holdingFitsChain(holding, input.chainKey)) continue;
    if (input.chainKey && holding.chainKey && holding.chainKey !== input.chainKey) continue;
    const chainKey = input.chainKey ?? holding.chainKey ?? "";
    const sell = addressKey(chainKey, holding.address);
    if (sell === addressKey(chainKey, input.tokenAddress)) continue;
    const sellAmount = input.sellAmount ?? fundedAmount(holding, input.minNativeReserve, input.notionalUsd);
    if (sellAmount === null) continue;
    const direct = hop(holding, sellAmount, input.tokenSymbol, input.tokenAddress);
    plans.push({ id: planId(`agg:${direct.sellSymbol}`, sell), kind: "aggregator", hop: direct });
    for (const [address, via] of quotes) {
      if (address === addressKey(via.pool.chainKey, holding.address)) continue;
      const quote = via.asset.symbol.toUpperCase();
      plans.push({
        id: planId(`two:${direct.sellSymbol}:${quote}`, `${sell}:${address}`),
        kind: "two_hop",
        first: hop(holding, sellAmount, quote, via.asset.address),
        second: {
          sellSymbol: quote,
          sellAddress: via.asset.address,
          buySymbol: direct.buySymbol,
          buyAddress: direct.buyAddress,
          sellAmount: "0",
          sellDecimals: via.asset.decimals,
        },
        quotePriceUsd: via.pool.quotePriceUsd ?? null,
        quoteDecimals: via.asset.decimals,
      });
    }
  }
  return plans;
}

export function combineHopImpact(firstPct: number, secondPct: number): number {
  const a = firstPct / 100;
  const b = secondPct / 100;
  return (1 - (1 - a) * (1 - b)) * 100;
}

function compareBuy(left: string, right: string): number {
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    const a = BigInt(left);
    const b = BigInt(right);
    if (a === b) return 0;
    return a > b ? 1 : -1;
  }
  return left.localeCompare(right);
}

export function hasKnownImpact(quote: RouteQuote): quote is PricedRoute {
  return quote.priceImpactPct !== null;
}

export function signableRoute(quote: RouteQuote): boolean {
  return quote.feeUsd >= 0 && quote.signable !== false;
}

export function pickRoute(quotes: readonly PricedRoute[], slippageCapBps: number, executionReserveBps = 0): PricedRoute | { kind: "none"; reason: string } {
  const capPct = Math.max(0, slippageCapBps - executionReserveBps) / 100;
  const ok = quotes.filter((quote) => quote.priceImpactPct <= capPct && signableRoute(quote));
  if (ok.length === 0) return { kind: "none", reason: "no route inside the slippage cap" };
  ok.sort((a, b) => {
    if (a.netOutputUsd !== undefined && b.netOutputUsd !== undefined && a.netOutputUsd !== b.netOutputUsd) return b.netOutputUsd - a.netOutputUsd;
    return a.priceImpactPct - b.priceImpactPct || a.feeUsd - b.feeUsd || (a.feeRank ?? 0) - (b.feeRank ?? 0) || compareBuy(b.buyAmount, a.buyAmount);
  });
  return ok[0];
}

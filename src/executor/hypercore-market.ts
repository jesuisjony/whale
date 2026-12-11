import type { SwapIntent } from "../domain.js";
import type { HyperMarket, HyperMarketQuery } from "../hyperliquid-markets.js";
import { buildOrder, cappedLimitPx, capReduceOnlySize, orderSize, wirePrice, type OrderAction, type PerpPosition } from "../hyperliquid.js";
import { belowPerpMinimum, HYPERLIQUID_MIN_ORDER_USD, type LimitConfig } from "../limits.js";

export type HyperMarketOf = (query: HyperMarketQuery) => Promise<HyperMarket | null>;

function marketQuery(token: SwapIntent["token"], market: "perp" | "spot"): HyperMarketQuery | string {
  if (token.chain.kind === "hypercore") return market === "perp" && token.chain.market === "perp" ? { market, coin: token.address } : `${token.address} is not a hypercore ${market} token`;
  if (token.chainKey === "hyperevm" && market === "spot") return { market, evmContract: token.address };
  return `${token.symbol} on ${token.chainKey} has no hyperliquid ${market} market`;
}

export async function tokenHyperMarket(intent: SwapIntent, deps: { hyperMarket?: HyperMarketOf; mode: "live" | "dry_run"; config: Pick<LimitConfig, "maxUsdPerTrade" | "maxLeverage"> }): Promise<HyperMarket | string> {
  const claim = intent.hyperliquid;
  const belowMinimum = claim?.market === "perp" ? belowPerpMinimum(deps.config, intent.notionalUsd) : null;
  if (belowMinimum) return belowMinimum;
  const marketOf = deps.hyperMarket;
  if (!claim || !marketOf) return "hyperliquid market unverifiable";
  const query = marketQuery(intent.token, claim.market);
  if (typeof query === "string") return query;
  let market: HyperMarket | null;
  try {
    market = await marketOf(query);
  } catch {
    return "hyperliquid market unverifiable";
  }
  if (!market) return `${intent.token.address} has no hyperliquid ${claim.market} market`;
  if (claim.coin !== market.coin || claim.assetIndex !== market.assetIndex) {
    return `hyperliquid ${claim.coin} asset ${claim.assetIndex} is not the ${claim.market} market of ${intent.token.address}, asset ${market.assetIndex}`;
  }
  return market;
}

export function hyperOrder(intent: SwapIntent, market: HyperMarket, mark: number, position: PerpPosition | null = null): OrderAction {
  const isBuy = intent.side === "buy";
  const reduceOnly = intent.reduceOnly === true;
  let size = orderSize(intent.notionalUsd, mark, market.szDecimals);
  let closesPosition = false;
  if (reduceOnly) {
    if (market.market !== "perp") throw new Error("reduceOnly applies only to a HyperCore perp");
    if (position === null) throw new Error("hyperliquid position unreadable");
    const opposing = isBuy ? "short" : "long";
    if (position.side !== opposing) throw new Error(`no open ${market.coin} ${opposing} position to reduce`);
    const capped = capReduceOnlySize(size, position.size, market.szDecimals);
    size = capped.size;
    closesPosition = capped.closesPosition;
  }
  const order = buildOrder({
    asset: market.assetIndex,
    isBuy,
    limitPx: wirePrice(cappedLimitPx(mark, isBuy, intent.slippageBps), market.szDecimals, market.market, isBuy),
    size,
    reduceOnly,
  });
  const { s, p } = order.orders[0]!;
  const usd = Number(s) * Math.min(Number(p), mark);
  if (market.market === "perp" && !closesPosition && usd < HYPERLIQUID_MIN_ORDER_USD) throw new Error(`hyperliquid perp order rounds to ${Math.floor(usd * 100) / 100} USD, under the ${HYPERLIQUID_MIN_ORDER_USD} USD minimum`);
  return order;
}

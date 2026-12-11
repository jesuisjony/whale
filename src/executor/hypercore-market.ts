import type { SwapIntent } from "../domain.js";
import type { HyperMarket, HyperMarketQuery } from "../hyperliquid-markets.js";
import { buildOrder, buildTriggerOrder, cappedLimitPx, capReduceOnlySize, orderSize, wirePrice, type HyperliquidAction, type OrderAction, type OrderWire, type PerpPosition, type TriggerTpsl } from "../hyperliquid.js";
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

function makeTriggerWire(
  market: HyperMarket,
  triggerPx: number,
  tpsl: TriggerTpsl,
  isBuy: boolean,
  size: number,
  slippageBps: number,
  isMarket: boolean,
): OrderWire {
  const limitPx = isMarket ? wirePrice(cappedLimitPx(triggerPx, isBuy, slippageBps), market.szDecimals, "perp", isBuy) : triggerPx;
  return buildTriggerOrder({ asset: market.assetIndex, isBuy, limitPx, triggerPx, size, tpsl, isMarket });
}

export function hyperOrder(intent: SwapIntent, market: HyperMarket, mark: number, position: PerpPosition | null = null): OrderAction {
  const isBuy = intent.side === "buy";
  const reduceOnly = intent.reduceOnly === true;
  const tif = intent.tif ?? "Ioc";
  const hasTriggers = intent.takeProfitPx !== undefined || intent.stopLossPx !== undefined;
  const isMarketTrigger = intent.triggerMarket ?? true;
  if (hasTriggers && market.market !== "perp") throw new Error("SL/TP trigger orders apply only to a HyperCore perp");
  if (reduceOnly && hasTriggers) {
    if (tif !== "Ioc" || intent.limitPx !== undefined) throw new Error("position TP/SL trigger orders do not accept tif or limitPx");
    if (position === null) throw new Error("hyperliquid position unreadable");
    const opposing = isBuy ? "short" : "long";
    if (position.side !== opposing) throw new Error(`no open ${market.coin} ${opposing} position to reduce`);
    const { size, closesPosition } = capReduceOnlySize(orderSize(intent.notionalUsd, mark, market.szDecimals), position.size, market.szDecimals);
    const triggers: OrderWire[] = [];
    if (intent.takeProfitPx !== undefined) {
      const wired = wirePrice(intent.takeProfitPx, market.szDecimals, "perp", isBuy);
      if (!isBuy && !(wired > mark)) throw new Error("takeProfitPx must be above mark price to close a long");
      if (isBuy && !(wired < mark)) throw new Error("takeProfitPx must be below mark price to close a short");
      triggers.push(makeTriggerWire(market, wired, "tp", isBuy, size, intent.slippageBps, isMarketTrigger));
    }
    if (intent.stopLossPx !== undefined) {
      const wired = wirePrice(intent.stopLossPx, market.szDecimals, "perp", isBuy);
      if (!isBuy && !(wired < mark)) throw new Error("stopLossPx must be below mark price to close a long");
      if (isBuy && !(wired > mark)) throw new Error("stopLossPx must be above mark price to close a short");
      triggers.push(makeTriggerWire(market, wired, "sl", isBuy, size, intent.slippageBps, isMarketTrigger));
    }
    for (const item of triggers) {
      const usd = Number(item.s) * Number(item.p);
      if (!closesPosition && usd < HYPERLIQUID_MIN_ORDER_USD) throw new Error(`hyperliquid perp order rounds to ${Math.floor(usd * 100) / 100} USD, under the ${HYPERLIQUID_MIN_ORDER_USD} USD minimum`);
    }
    return { type: "order", orders: triggers, grouping: "positionTpsl" };
  }
  if (tif === "Gtc" && !(intent.limitPx !== undefined && intent.limitPx > 0)) throw new Error("GTC limit order requires a positive limitPx");
  if (tif !== "Gtc" && intent.limitPx !== undefined) throw new Error("limitPx applies only to GTC limit orders");
  const refPx = tif === "Gtc" ? wirePrice(intent.limitPx!, market.szDecimals, market.market, isBuy) : mark;
  const entryLimitPx = tif === "Gtc" ? refPx : wirePrice(cappedLimitPx(mark, isBuy, intent.slippageBps), market.szDecimals, market.market, isBuy);
  const sizingPx = tif === "Gtc" && !isBuy ? Math.max(mark, refPx) : refPx;
  let size = orderSize(intent.notionalUsd, sizingPx, market.szDecimals);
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
    limitPx: entryLimitPx,
    size,
    reduceOnly,
    tif,
  });
  const { s, p } = order.orders[0]!;
  const usd = Number(s) * Math.min(Number(p), refPx);
  if (market.market === "perp" && !closesPosition && usd < HYPERLIQUID_MIN_ORDER_USD) throw new Error(`hyperliquid perp order rounds to ${Math.floor(usd * 100) / 100} USD, under the ${HYPERLIQUID_MIN_ORDER_USD} USD minimum`);
  if (!hasTriggers) return order;
  const triggers: OrderWire[] = [];
  if (intent.takeProfitPx !== undefined) {
    const wired = wirePrice(intent.takeProfitPx, market.szDecimals, "perp", !isBuy);
    if (isBuy && !(wired > refPx)) throw new Error("takeProfitPx must be above entry price for a buy");
    if (!isBuy && !(wired < refPx)) throw new Error("takeProfitPx must be below entry price for a sell");
    triggers.push(makeTriggerWire(market, wired, "tp", !isBuy, size, intent.slippageBps, isMarketTrigger));
  }
  if (intent.stopLossPx !== undefined) {
    const wired = wirePrice(intent.stopLossPx, market.szDecimals, "perp", !isBuy);
    if (isBuy && !(wired < refPx)) throw new Error("stopLossPx must be below entry price for a buy");
    if (!isBuy && !(wired > refPx)) throw new Error("stopLossPx must be above entry price for a sell");
    triggers.push(makeTriggerWire(market, wired, "sl", !isBuy, size, intent.slippageBps, isMarketTrigger));
  }
  return { type: "order", orders: [order.orders[0]!, ...triggers], grouping: "normalTpsl" };
}

export function hyperDryRunReason(market: HyperMarket, order: OrderAction, actions: readonly HyperliquidAction[]): string {
  const [step] = actions;
  const first = order.orders[0]!;
  const lev = market.market === "spot" ? "spot" : step?.type === "updateLeverage" ? `leverage ${step.leverage} isolated` : "open position leverage";
  const tifNote = "limit" in first.t && first.t.limit.tif !== "Ioc" ? ` tif ${first.t.limit.tif}` : "";
  const reduceNote = first.r ? ` reduceOnly size ${first.s}` : "";
  const groupNote = order.grouping !== "na" ? ` grouping ${order.grouping}` : "";
  const triggers = order.orders.flatMap((item) => ("trigger" in item.t ? [`${item.t.trigger.tpsl} ${item.t.trigger.triggerPx}`] : []));
  const triggerNote = triggers.length > 0 ? ` ${triggers.join(" ")}` : "";
  return `hypercore ${market.coin} asset ${market.assetIndex} ${lev} limit ${first.p}${tifNote}${reduceNote}${groupNote}${triggerNote} actions ${actions.map((item) => item.type).join(",")}`;
}

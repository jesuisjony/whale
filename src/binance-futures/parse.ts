import { binancePerpInputSchema, type BinancePerpInput, type BinancePerpRequest } from "./types.js";

function requireSymbol(parsed: BinancePerpInput): string {
  if (!parsed.symbol) throw new Error(`${parsed.action} requires symbol`);
  return parsed.symbol;
}

export function parseBinancePerp(raw: unknown): BinancePerpRequest {
  const parsed = binancePerpInputSchema.parse(raw);
  switch (parsed.action) {
    case "exchange_info":
      return { action: "exchange_info", symbol: requireSymbol(parsed) };
    case "mark_price":
      return { action: "mark_price", symbol: requireSymbol(parsed) };
    case "position_mode":
      return { action: "position_mode" };
    case "position_risk":
      return { action: "position_risk", ...(parsed.symbol ? { symbol: parsed.symbol } : {}) };
    case "open_orders":
      return { action: "open_orders", ...(parsed.symbol ? { symbol: parsed.symbol } : {}) };
    case "open_algo_orders":
      return { action: "open_algo_orders", ...(parsed.symbol ? { symbol: parsed.symbol } : {}) };
    case "user_trades":
      return {
        action: "user_trades",
        symbol: requireSymbol(parsed),
        ...(parsed.orderId !== undefined ? { orderId: parsed.orderId } : {}),
        ...(parsed.startTime !== undefined ? { startTime: parsed.startTime } : {}),
        ...(parsed.endTime !== undefined ? { endTime: parsed.endTime } : {}),
        ...(parsed.fromId !== undefined ? { fromId: parsed.fromId } : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      };
    case "get_order": {
      const symbol = requireSymbol(parsed);
      if (parsed.origClientOrderId === undefined && parsed.orderId === undefined) {
        throw new Error("get_order requires origClientOrderId or orderId");
      }
      return {
        action: "get_order",
        symbol,
        ...(parsed.origClientOrderId !== undefined ? { origClientOrderId: parsed.origClientOrderId } : {}),
        ...(parsed.orderId !== undefined ? { orderId: parsed.orderId } : {}),
      };
    }
    case "set_margin_leverage":
      return {
        action: "set_margin_leverage",
        mode: parsed.mode,
        symbol: requireSymbol(parsed),
        leverage: parsed.leverage ?? 1,
      };
    case "order": {
      const symbol = requireSymbol(parsed);
      if (!parsed.side) throw new Error("order requires side (BUY or SELL)");
      if (parsed.type !== "MARKET" && parsed.type !== "LIMIT") throw new Error("order requires type (MARKET or LIMIT)");
      if (parsed.quantity !== undefined && parsed.notionalUsd !== undefined) throw new Error("provide either quantity or notionalUsd, not both");
      if (parsed.quantity === undefined && parsed.notionalUsd === undefined) throw new Error("order requires quantity or notionalUsd");
      if (parsed.type === "LIMIT" && !parsed.price) throw new Error("LIMIT order requires price");
      return {
        action: "order",
        mode: parsed.mode,
        symbol,
        side: parsed.side,
        type: parsed.type,
        ...(parsed.quantity !== undefined ? { quantity: parsed.quantity } : {}),
        ...(parsed.notionalUsd !== undefined ? { notionalUsd: parsed.notionalUsd } : {}),
        ...(parsed.price !== undefined ? { price: parsed.price } : {}),
        ...(parsed.type === "LIMIT" ? { timeInForce: parsed.timeInForce ?? "GTC" } : {}),
        reduceOnly: parsed.reduceOnly ?? false,
        leverage: parsed.leverage ?? 1,
        slippageBps: parsed.slippageBps ?? 0,
        ...(parsed.newClientOrderId !== undefined ? { newClientOrderId: parsed.newClientOrderId } : {}),
      };
    }
    case "algo_order": {
      const symbol = requireSymbol(parsed);
      if (!parsed.side) throw new Error("algo_order requires side (BUY or SELL)");
      if (parsed.type !== "STOP_MARKET" && parsed.type !== "TAKE_PROFIT_MARKET") {
        throw new Error("algo_order requires type (STOP_MARKET or TAKE_PROFIT_MARKET)");
      }
      if (!parsed.triggerPrice) throw new Error("algo_order requires triggerPrice");
      if (parsed.reduceOnly === false) throw new Error("algo_order must be reduceOnly: true");
      if (parsed.quantity !== undefined && parsed.notionalUsd !== undefined) throw new Error("provide either quantity or notionalUsd, not both");
      if (parsed.quantity === undefined && parsed.notionalUsd === undefined) throw new Error("algo_order requires quantity or notionalUsd");
      return {
        action: "algo_order",
        mode: parsed.mode,
        symbol,
        side: parsed.side,
        type: parsed.type,
        triggerPrice: parsed.triggerPrice,
        ...(parsed.quantity !== undefined ? { quantity: parsed.quantity } : {}),
        ...(parsed.notionalUsd !== undefined ? { notionalUsd: parsed.notionalUsd } : {}),
        reduceOnly: true,
        ...(parsed.clientAlgoId !== undefined ? { clientAlgoId: parsed.clientAlgoId } : {}),
      };
    }
    case "cancel": {
      const symbol = requireSymbol(parsed);
      if (parsed.orderId === undefined && parsed.origClientOrderId === undefined) {
        throw new Error("cancel requires orderId or origClientOrderId");
      }
      return {
        action: "cancel",
        mode: parsed.mode,
        symbol,
        ...(parsed.orderId !== undefined ? { orderId: parsed.orderId } : {}),
        ...(parsed.origClientOrderId !== undefined ? { origClientOrderId: parsed.origClientOrderId } : {}),
      };
    }
    case "cancel_algo": {
      if (parsed.algoId === undefined && parsed.clientAlgoId === undefined) {
        throw new Error("cancel_algo requires algoId or clientAlgoId");
      }
      return {
        action: "cancel_algo",
        mode: parsed.mode,
        ...(parsed.symbol ? { symbol: parsed.symbol } : {}),
        ...(parsed.algoId !== undefined ? { algoId: parsed.algoId } : {}),
        ...(parsed.clientAlgoId !== undefined ? { clientAlgoId: parsed.clientAlgoId } : {}),
      };
    }
  }
}

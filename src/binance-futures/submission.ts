import { randomUUID } from "node:crypto";
import { BinanceApiError, type BinanceFuturesClient, type PlaceAlgoOrderParams, type PlaceOrderParams } from "./client.js";
import { compareDecimal } from "./math.js";
import type { OrderResult } from "./types.js";

function isRejection(error: unknown): boolean {
  return error instanceof BinanceApiError &&
    error.status >= 400 && error.status < 500 && error.status !== 408 &&
    error.code !== null && ![-1000, -1006, -1007, -2010, -4116].includes(error.code);
}

function matchesOrder(order: OrderResult, params: PlaceOrderParams): boolean {
  return order.symbol === params.symbol && order.clientOrderId === params.newClientOrderId &&
    order.side === params.side && order.type === params.type &&
    order.reduceOnly === Boolean(params.reduceOnly) && compareDecimal(order.origQty, params.quantity) === 0 &&
    (params.type !== "LIMIT" || order.timeInForce === (params.timeInForce ?? "GTC")) &&
    (params.price === undefined || compareDecimal(order.price, params.price) === 0);
}

export async function submitOrder(client: BinanceFuturesClient, params: PlaceOrderParams) {
  const newClientOrderId = params.newClientOrderId ?? randomUUID();
  const request = { ...params, newClientOrderId };
  const rejected = { status: "rejected", broadcast: false, newClientOrderId, reason: "Binance rejected the order" };
  const unknown = { status: "unknown", broadcast: true, newClientOrderId, reason: "Check get_order before retrying" };
  try {
    const order = await client.placeOrder(request);
    if (order.status === "REJECTED") return rejected;
    if (matchesOrder(order, request)) return { status: "sent", broadcast: true, order };
  } catch (error) {
    if (isRejection(error)) return rejected;
  }
  try {
    const order = await client.getOrder({ symbol: params.symbol, origClientOrderId: newClientOrderId });
    if (!matchesOrder(order, request)) return unknown;
    if (order.status === "REJECTED") return rejected;
    return { status: "sent", broadcast: true, order, recovered: true };
  } catch {
    return unknown;
  }
}

export async function submitAlgoOrder(client: BinanceFuturesClient, params: PlaceAlgoOrderParams) {
  const clientAlgoId = params.clientAlgoId ?? randomUUID();
  const rejected = { status: "rejected", broadcast: false, clientAlgoId, reason: "Binance rejected the protective order" };
  const unknown = { status: "unknown", broadcast: true, clientAlgoId, reason: "Check open_algo_orders and position_risk before retrying" };
  try {
    const algoOrder = await client.placeAlgoOrder({ ...params, clientAlgoId });
    if (["REJECTED", "EXPIRED", "CANCELED"].includes(algoOrder.algoStatus)) return rejected;
    if (algoOrder.algoStatus !== "NEW" || algoOrder.clientAlgoId !== clientAlgoId || algoOrder.symbol !== params.symbol ||
        algoOrder.side !== params.side || algoOrder.orderType !== params.type || !algoOrder.reduceOnly ||
        algoOrder.workingType !== "MARK_PRICE" || compareDecimal(algoOrder.quantity, params.quantity) !== 0 ||
        compareDecimal(algoOrder.triggerPrice, params.triggerPrice) !== 0) return unknown;
    return { status: "sent", broadcast: true, algoOrder };
  } catch (error) {
    return isRejection(error) ? rejected : unknown;
  }
}

import { createHmac } from "node:crypto";
import { z } from "zod";
import { redactText } from "../redact.js";
import { withTimeout } from "../timeout.js";
import { readVendorText, vendorResponse } from "../vendor-fetch.js";
import {
  DEFAULT_BINANCE_FUTURES_URL,
  DEFAULT_RECV_WINDOW_MS,
  DEFAULT_TIMEOUT_MS,
  rawAlgoOrderSchema,
  rawCancelAlgoSchema,
  rawExchangeInfoSchema,
  rawLeverageSchema,
  rawOrderSchema,
  rawPositionModeSchema,
  rawPositionRiskSchema,
  rawPremiumIndexSchema,
  rawUserTradeSchema,
  type AlgoOrderResult,
  type BinanceFuturesClientOptions,
  type CancelAlgoOrderResult,
  type CancelOrderResult,
  type LeverageResult,
  type MarginTypeResult,
  type MarkPriceInfo,
  type OpenAlgoOrder,
  type OpenOrder,
  type OrderResult,
  type PositionMode,
  type PositionRisk,
  type SymbolFilters,
  type UserTrade,
} from "./types.js";

export class BinanceApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | null,
    readonly msg: string,
  ) {
    super(message);
  }
}

export function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.append(key, String(value));
  }
  return search.toString();
}

export function signQuery(
  params: Record<string, string | number | boolean | undefined>,
  apiSecret: string,
  timestampMs: number,
  recvWindowMs = DEFAULT_RECV_WINDOW_MS,
): string {
  const base = buildQuery({ ...params, recvWindow: recvWindowMs, timestamp: timestampMs });
  const signature = createHmac("sha256", apiSecret).update(base).digest("hex");
  return `${base}&signature=${signature}`;
}

function parseFilterString(filter: Record<string, unknown> | undefined, field: string, fallback = "0"): string {
  const value = filter?.[field];
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

export function extractSymbolFilters(raw: z.output<typeof rawExchangeInfoSchema>["symbols"][number]): SymbolFilters {
  const find = (type: string) => raw.filters.find((filter) => filter.filterType === type);
  const price = find("PRICE_FILTER");
  const lot = find("LOT_SIZE");
  const marketLot = find("MARKET_LOT_SIZE") ?? lot;
  const minNotionalFilter = find("MIN_NOTIONAL");
  const tickSize = parseFilterString(price, "tickSize", "");
  const stepSize = parseFilterString(lot, "stepSize", "");
  if (!tickSize || !stepSize) throw new Error(`Binance exchangeInfo missing PRICE_FILTER or LOT_SIZE for ${raw.symbol}`);
  const rawMinNotional = minNotionalFilter?.notional ?? minNotionalFilter?.minNotional;
  const minNotional = rawMinNotional !== undefined ? Number(rawMinNotional) : 0;
  return {
    symbol: raw.symbol,
    status: raw.status,
    contractType: raw.contractType,
    pricePrecision: raw.pricePrecision,
    quantityPrecision: raw.quantityPrecision,
    tickSize,
    minPrice: parseFilterString(price, "minPrice", "0"),
    maxPrice: parseFilterString(price, "maxPrice", "0"),
    stepSize,
    minQty: parseFilterString(lot, "minQty", "0"),
    maxQty: parseFilterString(lot, "maxQty", "0"),
    marketStepSize: parseFilterString(marketLot, "stepSize", stepSize),
    marketMinQty: parseFilterString(marketLot, "minQty", parseFilterString(lot, "minQty", "0")),
    marketMaxQty: parseFilterString(marketLot, "maxQty", parseFilterString(lot, "maxQty", "0")),
    minNotional: Number.isFinite(minNotional) && minNotional >= 0 ? minNotional : 0,
  };
}

function parseBinanceError(text: string): { code: number | null; msg: string } {
  try {
    const parsed = JSON.parse(text) as { code?: unknown; msg?: unknown };
    const code = typeof parsed.code === "number" ? parsed.code : null;
    const msg = typeof parsed.msg === "string" ? parsed.msg : text.slice(0, 200);
    return { code, msg };
  } catch {
    return { code: null, msg: text.slice(0, 200) };
  }
}

export type PlaceOrderParams = {
  symbol: string;
  side: "BUY" | "SELL";
  type: "MARKET" | "LIMIT";
  quantity: string;
  price?: string;
  timeInForce?: "GTC" | "IOC" | "FOK";
  reduceOnly?: boolean;
  newClientOrderId?: string;
};

export type PlaceAlgoOrderParams = {
  symbol: string;
  side: "BUY" | "SELL";
  type: "STOP_MARKET" | "TAKE_PROFIT_MARKET";
  triggerPrice: string;
  quantity: string;
  reduceOnly?: true;
  clientAlgoId?: string;
};

export type BinanceFuturesClient = {
  hasCredentials: boolean;
  exchangeInfo: (symbol?: string) => Promise<SymbolFilters[]>;
  symbolFilters: (symbol: string) => Promise<SymbolFilters>;
  markPrice: (symbol: string) => Promise<MarkPriceInfo>;
  positionMode: () => Promise<PositionMode>;
  assertOneWayMode: () => Promise<PositionMode>;
  positionRisk: (symbol?: string) => Promise<PositionRisk[]>;
  openOrders: (symbol?: string) => Promise<OpenOrder[]>;
  openAlgoOrders: (symbol?: string) => Promise<OpenAlgoOrder[]>;
  userTrades: (params: { symbol: string; orderId?: number; startTime?: number; endTime?: number; fromId?: number; limit?: number }) => Promise<UserTrade[]>;
  getOrder: (params: { symbol: string; origClientOrderId?: string; orderId?: number }) => Promise<OpenOrder>;
  setMarginType: (symbol: string, marginType: "ISOLATED" | "CROSSED") => Promise<MarginTypeResult>;
  setLeverage: (symbol: string, leverage: number) => Promise<LeverageResult>;
  placeOrder: (params: PlaceOrderParams) => Promise<OrderResult>;
  placeAlgoOrder: (params: PlaceAlgoOrderParams) => Promise<AlgoOrderResult>;
  cancelOrder: (params: { symbol: string; orderId?: number; origClientOrderId?: string }) => Promise<CancelOrderResult>;
  cancelAlgoOrder: (params: { algoId?: number; clientAlgoId?: string }) => Promise<CancelAlgoOrderResult>;
};

export function createBinanceFuturesClient(options: BinanceFuturesClientOptions = {}): BinanceFuturesClient {
  const baseUrl = (options.baseUrl ?? DEFAULT_BINANCE_FUTURES_URL).replace(/\/$/, "");
  const apiKey = options.apiKey?.trim() || null;
  const apiSecret = options.apiSecret?.trim() || null;
  const recvWindowMs = options.recvWindowMs ?? DEFAULT_RECV_WINDOW_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const secrets = [apiKey, apiSecret].filter((value): value is string => typeof value === "string" && value.length >= 8);
  const hasCredentials = Boolean(apiKey && apiSecret);

  function requireCredentials(): { apiKey: string; apiSecret: string } {
    if (!apiKey || !apiSecret) {
      throw new Error("BINANCE_FUTURES_API_KEY and BINANCE_FUTURES_API_SECRET are required for signed Binance Futures calls");
    }
    return { apiKey, apiSecret };
  }

  async function requestJson(
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    params: Record<string, string | number | boolean | undefined>,
    signed: boolean,
  ): Promise<unknown> {
    const headers: Record<string, string> = {};
    let query: string;
    if (signed) {
      const creds = requireCredentials();
      headers["X-MBX-APIKEY"] = creds.apiKey;
      query = signQuery(params, creds.apiSecret, now(), recvWindowMs);
    } else {
      query = buildQuery(params);
    }
    const url = query.length > 0 ? `${baseUrl}${endpoint}?${query}` : `${baseUrl}${endpoint}`;
    return withTimeout(timeoutMs, async (signal) => {
      const response = await vendorResponse(fetchImpl, url, { method, headers, signal });
      const text = await readVendorText(response);
      if (!response.ok) {
        const parsed = parseBinanceError(text);
        const safeMsg = redactText(parsed.msg, secrets);
        throw new BinanceApiError(
          `Binance Futures ${method} ${endpoint} failed (${response.status}${parsed.code !== null ? ` code ${parsed.code}` : ""}): ${safeMsg}`,
          response.status,
          parsed.code,
          safeMsg,
        );
      }
      return JSON.parse(text) as unknown;
    });
  }

  async function exchangeInfo(symbol?: string): Promise<SymbolFilters[]> {
    const raw = rawExchangeInfoSchema.parse(await requestJson("GET", "/fapi/v1/exchangeInfo", {}, false));
    const filtered = symbol ? raw.symbols.filter((entry) => entry.symbol === symbol) : raw.symbols;
    return filtered.map(extractSymbolFilters);
  }

  async function symbolFilters(symbol: string): Promise<SymbolFilters> {
    const list = await exchangeInfo(symbol);
    const found = list[0];
    if (!found) throw new Error(`${symbol} is not listed on Binance USDT-M Futures`);
    return found;
  }

  async function markPrice(symbol: string): Promise<MarkPriceInfo> {
    const raw = rawPremiumIndexSchema.parse(await requestJson("GET", "/fapi/v1/premiumIndex", { symbol }, false));
    const mark = Number(raw.markPrice);
    if (!(mark > 0) || !Number.isFinite(mark)) throw new Error(`Binance Futures returned invalid markPrice for ${symbol}`);
    const index = raw.indexPrice !== undefined ? Number(raw.indexPrice) : null;
    const funding = raw.lastFundingRate !== undefined ? Number(raw.lastFundingRate) : null;
    return {
      symbol: raw.symbol,
      markPrice: mark,
      indexPrice: index !== null && Number.isFinite(index) ? index : null,
      lastFundingRate: funding !== null && Number.isFinite(funding) ? funding : null,
      nextFundingTime: raw.nextFundingTime ?? null,
      time: raw.time ?? null,
    };
  }

  async function positionMode(): Promise<PositionMode> {
    const raw = rawPositionModeSchema.parse(await requestJson("GET", "/fapi/v1/positionSide/dual", {}, true));
    return { dualSidePosition: raw.dualSidePosition, oneWay: !raw.dualSidePosition };
  }

  async function assertOneWayMode(): Promise<PositionMode> {
    const mode = await positionMode();
    if (mode.dualSidePosition) {
      throw new Error("Binance Futures account is in Hedge Mode (dualSidePosition=true); switch to One-Way Mode before trading");
    }
    return mode;
  }

  async function positionRisk(symbol?: string): Promise<PositionRisk[]> {
    const raw = z.array(rawPositionRiskSchema).parse(await requestJson("GET", "/fapi/v2/positionRisk", { symbol }, true));
    return raw;
  }

  async function openOrders(symbol?: string): Promise<OpenOrder[]> {
    return z.array(rawOrderSchema).parse(await requestJson("GET", "/fapi/v1/openOrders", { symbol }, true));
  }

  async function openAlgoOrders(symbol?: string): Promise<OpenAlgoOrder[]> {
    const body = await requestJson("GET", "/fapi/v1/openAlgoOrders", { symbol }, true);
    const list = Array.isArray(body) ? body : z.object({ orders: z.array(z.unknown()) }).parse(body).orders;
    return z.array(rawAlgoOrderSchema).parse(list);
  }

  async function userTrades(params: {
    symbol: string;
    orderId?: number;
    startTime?: number;
    endTime?: number;
    fromId?: number;
    limit?: number;
  }): Promise<UserTrade[]> {
    return z.array(rawUserTradeSchema).parse(await requestJson("GET", "/fapi/v1/userTrades", params, true));
  }

  async function getOrder(params: { symbol: string; origClientOrderId?: string; orderId?: number }): Promise<OpenOrder> {
    if (params.origClientOrderId === undefined && params.orderId === undefined) {
      throw new Error("getOrder requires origClientOrderId or orderId");
    }
    return rawOrderSchema.parse(await requestJson("GET", "/fapi/v1/order", params, true));
  }

  async function setMarginType(symbol: string, marginType: "ISOLATED" | "CROSSED"): Promise<MarginTypeResult> {
    try {
      await requestJson("POST", "/fapi/v1/marginType", { symbol, marginType }, true);
      return { symbol, marginType, alreadySet: false };
    } catch (error) {
      if (error instanceof BinanceApiError && error.code === -4046) {
        return { symbol, marginType, alreadySet: true };
      }
      throw error;
    }
  }

  async function setLeverage(symbol: string, leverage: number): Promise<LeverageResult> {
    return rawLeverageSchema.parse(await requestJson("POST", "/fapi/v1/leverage", { symbol, leverage }, true));
  }

  async function placeOrder(params: PlaceOrderParams): Promise<OrderResult> {
    const query: Record<string, string | number | boolean | undefined> = {
      symbol: params.symbol,
      side: params.side,
      type: params.type,
      quantity: params.quantity,
      newOrderRespType: "RESULT",
      ...(params.type === "LIMIT" ? { price: params.price, timeInForce: params.timeInForce ?? "GTC" } : {}),
      ...(params.reduceOnly ? { reduceOnly: "true" } : {}),
      ...(params.newClientOrderId ? { newClientOrderId: params.newClientOrderId } : {}),
    };
    return rawOrderSchema.parse(await requestJson("POST", "/fapi/v1/order", query, true));
  }

  async function placeAlgoOrder(params: PlaceAlgoOrderParams): Promise<AlgoOrderResult> {
    const query: Record<string, string | number | boolean | undefined> = {
      algoType: "CONDITIONAL",
      symbol: params.symbol,
      side: params.side,
      type: params.type,
      triggerPrice: params.triggerPrice,
      quantity: params.quantity,
      workingType: "MARK_PRICE",
      reduceOnly: "true",
      ...(params.clientAlgoId ? { clientAlgoId: params.clientAlgoId } : {}),
    };
    return rawAlgoOrderSchema.parse(await requestJson("POST", "/fapi/v1/algoOrder", query, true));
  }

  async function cancelOrder(params: { symbol: string; orderId?: number; origClientOrderId?: string }): Promise<CancelOrderResult> {
    if (params.orderId === undefined && params.origClientOrderId === undefined) {
      throw new Error("cancelOrder requires orderId or origClientOrderId");
    }
    return rawOrderSchema.parse(await requestJson("DELETE", "/fapi/v1/order", params, true));
  }

  async function cancelAlgoOrder(params: { algoId?: number; clientAlgoId?: string }): Promise<CancelAlgoOrderResult> {
    if (params.algoId === undefined && params.clientAlgoId === undefined) {
      throw new Error("cancelAlgoOrder requires algoId or clientAlgoId");
    }
    return rawCancelAlgoSchema.parse(await requestJson("DELETE", "/fapi/v1/algoOrder", params, true));
  }

  return {
    hasCredentials,
    exchangeInfo,
    symbolFilters,
    markPrice,
    positionMode,
    assertOneWayMode,
    positionRisk,
    openOrders,
    openAlgoOrders,
    userTrades,
    getOrder,
    setMarginType,
    setLeverage,
    placeOrder,
    placeAlgoOrder,
    cancelOrder,
    cancelAlgoOrder,
  };
}

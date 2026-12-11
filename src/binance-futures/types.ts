import { z } from "zod";

export const DEFAULT_BINANCE_FUTURES_URL = "https://fapi.binance.com";
export const DEFAULT_RECV_WINDOW_MS = 5_000;
export const DEFAULT_TIMEOUT_MS = 10_000;

export type BinanceFuturesClientOptions = {
  baseUrl?: string;
  apiKey?: string | null;
  apiSecret?: string | null;
  recvWindowMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export type SymbolFilters = {
  symbol: string;
  status: string;
  contractType: string;
  pricePrecision: number;
  quantityPrecision: number;
  tickSize: string;
  minPrice: string;
  maxPrice: string;
  stepSize: string;
  minQty: string;
  maxQty: string;
  marketStepSize: string;
  marketMinQty: string;
  marketMaxQty: string;
  minNotional: number;
};

export type MarkPriceInfo = {
  symbol: string;
  markPrice: number;
  indexPrice: number | null;
  lastFundingRate: number | null;
  nextFundingTime: number | null;
  time: number | null;
};

export type PositionMode = {
  dualSidePosition: boolean;
  oneWay: boolean;
};

export type PositionRisk = {
  symbol: string;
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  unRealizedProfit: string;
  liquidationPrice: string;
  leverage: string;
  marginType: string;
  isolatedMargin: string;
  positionSide: string;
  notional: string;
  updateTime: number;
};

export type OrderResult = {
  orderId: number;
  symbol: string;
  status: string;
  clientOrderId: string;
  price: string;
  avgPrice: string;
  origQty: string;
  executedQty: string;
  cumQuote: string;
  timeInForce: string;
  type: string;
  reduceOnly: boolean;
  side: string;
  updateTime: number;
};

export type OpenOrder = OrderResult & {
  stopPrice: string;
  workingType: string;
};

export type OpenAlgoOrder = {
  algoId: number;
  clientAlgoId: string;
  algoType: string;
  orderType: string;
  symbol: string;
  side: string;
  positionSide: string;
  quantity: string;
  algoStatus: string;
  triggerPrice: string;
  workingType: string;
  reduceOnly: boolean;
  createTime: number;
  updateTime: number;
};

export type UserTrade = {
  id: number;
  symbol: string;
  orderId: number;
  side: string;
  price: string;
  qty: string;
  realizedPnl: string;
  quoteQty: string;
  commission: string;
  commissionAsset: string;
  time: number;
  buyer: boolean;
  maker: boolean;
  positionSide: string;
};

export type MarginTypeResult = {
  symbol: string;
  marginType: "ISOLATED" | "CROSSED";
  alreadySet: boolean;
};

export type LeverageResult = {
  symbol: string;
  leverage: number;
  maxNotionalValue: string;
};

export type AlgoOrderResult = {
  algoId: number;
  clientAlgoId: string;
  algoType: string;
  orderType: string;
  symbol: string;
  side: string;
  quantity: string;
  algoStatus: string;
  triggerPrice: string;
  workingType: string;
  reduceOnly: boolean;
  createTime: number;
  updateTime: number;
};

export type CancelOrderResult = {
  orderId: number;
  symbol: string;
  status: string;
  clientOrderId: string;
  origQty: string;
  executedQty: string;
  price: string;
  side: string;
  type: string;
  updateTime: number;
};

export type CancelAlgoOrderResult = {
  algoId: number;
  clientAlgoId: string;
  code: string;
  msg: string;
};

export const BINANCE_SYMBOL = /^[A-Z0-9]{2,30}$/;
export const CLIENT_ORDER_ID = /^[A-Za-z0-9._:/-]{1,36}$/;

const numericString = z
  .union([z.string().regex(/^\d+(?:\.\d+)?$/), z.number().positive()])
  .transform((value) => (typeof value === "string" ? value : value.toFixed(12).replace(/\.?0+$/, "") || "0"));

export const binancePerpInputSchema = z
  .object({
    action: z.enum([
      "exchange_info",
      "mark_price",
      "position_mode",
      "position_risk",
      "open_orders",
      "open_algo_orders",
      "user_trades",
      "get_order",
      "set_margin_leverage",
      "order",
      "algo_order",
      "cancel",
      "cancel_algo",
    ]),
    mode: z.enum(["dry_run", "paper", "live"]).default("dry_run"),
    symbol: z.string().regex(BINANCE_SYMBOL).optional(),
    side: z.enum(["BUY", "SELL"]).optional(),
    type: z.enum(["MARKET", "LIMIT", "STOP_MARKET", "TAKE_PROFIT_MARKET"]).optional(),
    quantity: numericString.optional(),
    notionalUsd: z.number().positive().optional(),
    price: numericString.optional(),
    triggerPrice: numericString.optional(),
    timeInForce: z.enum(["GTC", "IOC", "FOK"]).optional(),
    reduceOnly: z.boolean().optional(),
    leverage: z.number().int().min(1).max(125).optional(),
    slippageBps: z.number().int().min(0).max(10_000).optional(),
    newClientOrderId: z.string().regex(CLIENT_ORDER_ID).optional(),
    origClientOrderId: z.string().regex(CLIENT_ORDER_ID).optional(),
    orderId: z.number().int().positive().optional(),
    algoId: z.number().int().positive().optional(),
    clientAlgoId: z.string().regex(CLIENT_ORDER_ID).optional(),
    startTime: z.number().int().nonnegative().optional(),
    endTime: z.number().int().nonnegative().optional(),
    fromId: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(1_000).optional(),
  })
  .strict();

export type BinancePerpInput = z.output<typeof binancePerpInputSchema>;

export type BinancePerpMode = "dry_run" | "paper" | "live";

export type BinancePerpRequest =
  | { action: "exchange_info"; symbol: string }
  | { action: "mark_price"; symbol: string }
  | { action: "position_mode" }
  | { action: "position_risk"; symbol?: string }
  | { action: "open_orders"; symbol?: string }
  | { action: "open_algo_orders"; symbol?: string }
  | { action: "user_trades"; symbol: string; orderId?: number; startTime?: number; endTime?: number; fromId?: number; limit?: number }
  | { action: "get_order"; symbol: string; origClientOrderId?: string; orderId?: number }
  | { action: "set_margin_leverage"; mode: BinancePerpMode; symbol: string; leverage: number }
  | {
      action: "order";
      mode: BinancePerpMode;
      symbol: string;
      side: "BUY" | "SELL";
      type: "MARKET" | "LIMIT";
      quantity?: string;
      notionalUsd?: number;
      price?: string;
      timeInForce?: "GTC" | "IOC" | "FOK";
      reduceOnly: boolean;
      leverage: number;
      slippageBps: number;
      newClientOrderId?: string;
    }
  | {
      action: "algo_order";
      mode: BinancePerpMode;
      symbol: string;
      side: "BUY" | "SELL";
      type: "STOP_MARKET" | "TAKE_PROFIT_MARKET";
      triggerPrice: string;
      quantity?: string;
      notionalUsd?: number;
      reduceOnly: true;
      clientAlgoId?: string;
    }
  | { action: "cancel"; mode: BinancePerpMode; symbol: string; orderId?: number; origClientOrderId?: string }
  | { action: "cancel_algo"; mode: BinancePerpMode; symbol?: string; algoId?: number; clientAlgoId?: string };

export const rawExchangeInfoSchema = z.object({
  symbols: z.array(
    z
      .object({
        symbol: z.string(),
        status: z.string().optional().default("TRADING"),
        contractType: z.string().optional().default("PERPETUAL"),
        pricePrecision: z.number().int().nonnegative().optional().default(8),
        quantityPrecision: z.number().int().nonnegative().optional().default(8),
        filters: z.array(z.record(z.string(), z.unknown())),
      })
      .loose(),
  ),
});

export const rawPremiumIndexSchema = z
  .object({
    symbol: z.string(),
    markPrice: z.string(),
    indexPrice: z.string().optional(),
    lastFundingRate: z.string().optional(),
    nextFundingTime: z.number().optional(),
    time: z.number().optional(),
  })
  .loose();

export const rawPositionModeSchema = z.object({ dualSidePosition: z.boolean() }).loose();

export const rawPositionRiskSchema = z
  .object({
    symbol: z.string(),
    positionAmt: z.string(),
    entryPrice: z.string().optional().default("0"),
    markPrice: z.string().optional().default("0"),
    unRealizedProfit: z.string().optional().default("0"),
    liquidationPrice: z.string().optional().default("0"),
    leverage: z.string().optional().default("1"),
    marginType: z.string().optional().default("isolated"),
    isolatedMargin: z.string().optional().default("0"),
    positionSide: z.string().optional().default("BOTH"),
    notional: z.string().optional().default("0"),
    updateTime: z.number().optional().default(0),
  })
  .loose();

export const rawOrderSchema = z
  .object({
    orderId: z.number().int(),
    symbol: z.string(),
    status: z.string(),
    clientOrderId: z.string().optional().default(""),
    price: z.string().optional().default("0"),
    avgPrice: z.string().optional().default("0"),
    origQty: z.string().optional().default("0"),
    executedQty: z.string().optional().default("0"),
    cumQuote: z.string().optional().default("0"),
    timeInForce: z.string().optional().default("GTC"),
    type: z.string(),
    reduceOnly: z.boolean().optional().default(false),
    side: z.string(),
    stopPrice: z.string().optional().default("0"),
    workingType: z.string().optional().default("CONTRACT_PRICE"),
    updateTime: z.number().optional().default(0),
  })
  .loose();

export const rawAlgoOrderSchema = z
  .object({
    algoId: z.number().int(),
    clientAlgoId: z.string().optional().default(""),
    algoType: z.string().optional().default("CONDITIONAL"),
    orderType: z.string().optional().default(""),
    symbol: z.string(),
    side: z.string(),
    positionSide: z.string().optional().default("BOTH"),
    quantity: z.string().optional().default("0"),
    algoStatus: z.string().optional().default("NEW"),
    triggerPrice: z.string().optional().default("0"),
    workingType: z.string().optional().default("MARK_PRICE"),
    reduceOnly: z.boolean().optional().default(true),
    createTime: z.number().optional().default(0),
    updateTime: z.number().optional().default(0),
  })
  .loose();

export const rawUserTradeSchema = z
  .object({
    id: z.number().int(),
    symbol: z.string(),
    orderId: z.number().int(),
    side: z.string(),
    price: z.string(),
    qty: z.string(),
    realizedPnl: z.string().optional().default("0"),
    quoteQty: z.string().optional().default("0"),
    commission: z.string().optional().default("0"),
    commissionAsset: z.string().optional().default(""),
    time: z.number().optional().default(0),
    buyer: z.boolean().optional().default(false),
    maker: z.boolean().optional().default(false),
    positionSide: z.string().optional().default("BOTH"),
  })
  .loose();

export const rawLeverageSchema = z
  .object({
    symbol: z.string(),
    leverage: z.number().int(),
    maxNotionalValue: z.string().optional().default("0"),
  })
  .loose();

export const rawCancelAlgoSchema = z
  .object({
    algoId: z.number().int(),
    clientAlgoId: z.string().optional().default(""),
    code: z.union([z.string(), z.number()]).transform((value) => String(value)).optional().default("200"),
    msg: z.string().optional().default("success"),
  })
  .loose();

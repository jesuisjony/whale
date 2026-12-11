import { z } from "zod";
import type { AppConfig } from "../config.js";
import { createBinanceFuturesClient, type BinanceFuturesClient } from "./client.js";
import { applySlippagePrice, computeNotionalUsd, sizeAlgoOrder, sizeOrder } from "./math.js";
import { binancePerpInputSchema, type BinancePerpRequest, type SymbolFilters } from "./types.js";

export { parseBinancePerp } from "./parse.js";

export const BINANCE_PERP_PAPER_ORDER_REASON = "paper: simulated Binance USDT-M fill at mark price adjusted by slippageBps. nothing was signed or sent";
export const BINANCE_PERP_PAPER_ALGO_REASON = "paper: simulated Binance USDT-M reduce-only MARK_PRICE algo order. nothing was signed or sent";
export const BINANCE_PERP_PAPER_CANCEL_REASON = "paper: simulated Binance USDT-M cancel. nothing was signed or sent";
export const BINANCE_PERP_PAPER_MARGIN_REASON = "paper: simulated Binance USDT-M isolated margin and leverage update. nothing was signed or sent";
export const BINANCE_PERP_LIVE_GATE_REASON = "live Binance Futures actions require WHALE_BROADCAST=true";
export const BINANCE_PERP_CREDS_REASON = "BINANCE_FUTURES_API_KEY and BINANCE_FUTURES_API_SECRET are required";

export const BINANCE_PERP_TOOL = {
  name: "binance_perp",
  description:
    "Read and trade Binance USDT-M perpetual futures (separate from Hyperliquid perp). Read actions: exchange_info (tickSize, stepSize, minQty, maxQty, minNotional), mark_price (premiumIndex), position_mode (one-way vs hedge check), position_risk, open_orders, open_algo_orders, user_trades (for exit fill lookup), and get_order (by origClientOrderId or orderId). Write actions: set_margin_leverage (ISOLATED margin and leverage, default 1x), order (MARKET or LIMIT, long BUY or short SELL, with tick/step rounding, minNotional validation, and optional reduceOnly), algo_order (reduce-only STOP_MARKET or TAKE_PROFIT_MARKET via /fapi/v1/algoOrder with workingType=MARK_PRICE), cancel, and cancel_algo. Default mode is dry_run (validates filters, rounding, minNotional, and configured caps without credentials or network writes). Explicit mode paper is stateless: simulates fills at mark price adjusted by slippageBps (or rounded limit price) with venue rounding and minNotional checks, requires no credentials, keeps no ledger, balances, or PnL, and sends nothing even with WHALE_BROADCAST=true. mode live requires WHALE_BROADCAST=true plus BINANCE_FUTURES_API_KEY and BINANCE_FUTURES_API_SECRET from whale-executor env vars, verifies one-way position mode, sets ISOLATED margin and leverage on entry orders, and submits HMAC-SHA256 signed requests.",
  inputSchema: z.toJSONSchema(binancePerpInputSchema, { io: "input" }),
} as const;

export type BinancePerpDeps = {
  client: BinanceFuturesClient;
  live: boolean;
  killSwitch: boolean;
  maxUsdPerTrade: number | null;
  maxLeverage: number | null;
  maxSlippageBps: number;
};

export function binancePerpDepsFromConfig(
  config: AppConfig,
  fetchImpl: typeof fetch = fetch,
  now?: () => number,
): BinancePerpDeps {
  return {
    client: createBinanceFuturesClient({
      baseUrl: config.binanceFuturesUrl,
      apiKey: config.keys.binanceFuturesKey,
      apiSecret: config.keys.binanceFuturesSecret,
      fetchImpl,
      now,
    }),
    live: config.live,
    killSwitch: config.killSwitch,
    maxUsdPerTrade: config.maxUsdPerTrade,
    maxLeverage: config.maxLeverage,
    maxSlippageBps: config.maxSlippageBps,
  };
}

function skip(action: BinancePerpRequest["action"], reason: string) {
  return { kind: "binance_perp" as const, action, status: "skipped" as const, broadcast: false, reason };
}

function gateWrite(mode: "dry_run" | "paper" | "live", deps: BinancePerpDeps): string | null {
  if (mode === "live") {
    if (!deps.live) return BINANCE_PERP_LIVE_GATE_REASON;
    if (deps.killSwitch) return "kill switch is on";
    if (!deps.client.hasCredentials) return BINANCE_PERP_CREDS_REASON;
  } else if (mode === "dry_run" && deps.killSwitch) {
    return "kill switch is on";
  }
  return null;
}

function checkLeverageCap(deps: BinancePerpDeps, leverage: number): string | null {
  if (deps.maxLeverage !== null && leverage > deps.maxLeverage) {
    return `leverage ${leverage}x exceeds MAX_PERP_LEVERAGE ${deps.maxLeverage}x`;
  }
  return null;
}

function checkNotionalCap(deps: BinancePerpDeps, notionalUsd: number, reduceOnly: boolean): string | null {
  if (!reduceOnly && deps.maxUsdPerTrade !== null && notionalUsd > deps.maxUsdPerTrade) {
    return `order notional ${notionalUsd} USDT exceeds MAX_USD_PER_TRADE ${deps.maxUsdPerTrade} USD`;
  }
  return null;
}

function checkTradingStatus(filters: SymbolFilters): string | null {
  if (filters.status !== "TRADING") return `${filters.symbol} is not TRADING on Binance Futures (status ${filters.status})`;
  return null;
}

export async function runBinancePerp(request: BinancePerpRequest, deps: BinancePerpDeps): Promise<unknown> {
  const { client } = deps;
  switch (request.action) {
    case "exchange_info": {
      const filters = await client.symbolFilters(request.symbol);
      return { kind: "binance_perp", action: "exchange_info", status: "ok", filters };
    }
    case "mark_price": {
      const mark = await client.markPrice(request.symbol);
      return { kind: "binance_perp", action: "mark_price", status: "ok", mark };
    }
    case "position_mode": {
      if (!client.hasCredentials) return skip("position_mode", BINANCE_PERP_CREDS_REASON);
      const mode = await client.positionMode();
      return { kind: "binance_perp", action: "position_mode", status: "ok", ...mode };
    }
    case "position_risk": {
      if (!client.hasCredentials) return skip("position_risk", BINANCE_PERP_CREDS_REASON);
      const positions = await client.positionRisk(request.symbol);
      return { kind: "binance_perp", action: "position_risk", status: "ok", positions };
    }
    case "open_orders": {
      if (!client.hasCredentials) return skip("open_orders", BINANCE_PERP_CREDS_REASON);
      const orders = await client.openOrders(request.symbol);
      return { kind: "binance_perp", action: "open_orders", status: "ok", orders };
    }
    case "open_algo_orders": {
      if (!client.hasCredentials) return skip("open_algo_orders", BINANCE_PERP_CREDS_REASON);
      const orders = await client.openAlgoOrders(request.symbol);
      return { kind: "binance_perp", action: "open_algo_orders", status: "ok", orders };
    }
    case "user_trades": {
      if (!client.hasCredentials) return skip("user_trades", BINANCE_PERP_CREDS_REASON);
      const trades = await client.userTrades({
        symbol: request.symbol,
        ...(request.orderId !== undefined ? { orderId: request.orderId } : {}),
        ...(request.startTime !== undefined ? { startTime: request.startTime } : {}),
        ...(request.endTime !== undefined ? { endTime: request.endTime } : {}),
        ...(request.fromId !== undefined ? { fromId: request.fromId } : {}),
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
      });
      return { kind: "binance_perp", action: "user_trades", status: "ok", trades };
    }
    case "get_order": {
      if (!client.hasCredentials) return skip("get_order", BINANCE_PERP_CREDS_REASON);
      const order = await client.getOrder({
        symbol: request.symbol,
        ...(request.origClientOrderId !== undefined ? { origClientOrderId: request.origClientOrderId } : {}),
        ...(request.orderId !== undefined ? { orderId: request.orderId } : {}),
      });
      return { kind: "binance_perp", action: "get_order", status: "ok", order };
    }
    case "set_margin_leverage": {
      const blocked = gateWrite(request.mode, deps);
      if (blocked) return skip("set_margin_leverage", blocked);
      if (request.mode !== "paper") {
        const levErr = checkLeverageCap(deps, request.leverage);
        if (levErr) return skip("set_margin_leverage", levErr);
      }
      const filters = await client.symbolFilters(request.symbol);
      const statusErr = checkTradingStatus(filters);
      if (statusErr) return skip("set_margin_leverage", statusErr);
      const plan = { symbol: request.symbol, marginType: "ISOLATED" as const, leverage: request.leverage };
      if (request.mode === "paper") {
        return { kind: "binance_perp", action: "set_margin_leverage", status: "paper_ok", broadcast: false, plan, reason: BINANCE_PERP_PAPER_MARGIN_REASON };
      }
      if (request.mode === "dry_run") {
        return { kind: "binance_perp", action: "set_margin_leverage", status: "would_send", broadcast: false, plan, reason: `dry_run: would verify one-way mode, set ${request.symbol} to ISOLATED margin and ${request.leverage}x leverage` };
      }
      await client.assertOneWayMode();
      const margin = await client.setMarginType(request.symbol, "ISOLATED");
      const leverage = await client.setLeverage(request.symbol, request.leverage);
      return { kind: "binance_perp", action: "set_margin_leverage", status: "sent", broadcast: true, margin, leverage };
    }
    case "order": {
      const blocked = gateWrite(request.mode, deps);
      if (blocked) return skip("order", blocked);
      if (request.mode !== "paper") {
        const levErr = checkLeverageCap(deps, request.leverage);
        if (levErr) return skip("order", levErr);
      }
      let filters: SymbolFilters;
      try {
        filters = await client.symbolFilters(request.symbol);
      } catch (error) {
        return skip("order", error instanceof Error ? error.message : `${request.symbol} filters unavailable`);
      }
      const statusErr = checkTradingStatus(filters);
      if (statusErr) return skip("order", statusErr);
      const mark = await client.markPrice(request.symbol);
      let sized;
      try {
        sized = sizeOrder({
          filters,
          side: request.side,
          type: request.type,
          quantity: request.quantity,
          notionalUsd: request.notionalUsd,
          price: request.price,
          markPrice: mark.markPrice,
          reduceOnly: request.reduceOnly,
        });
      } catch (error) {
        return skip("order", error instanceof Error ? error.message : "order sizing failed");
      }
      if (request.mode !== "paper") {
        const capErr = checkNotionalCap(deps, sized.notionalUsd, request.reduceOnly);
        if (capErr) return skip("order", capErr);
      }
      if (request.mode === "paper") {
        let fillPrice: string;
        try {
          fillPrice =
            request.type === "MARKET"
              ? applySlippagePrice(mark.markPrice, request.side, request.slippageBps, filters.tickSize)
              : (sized.price as string);
        } catch (error) {
          return skip("order", error instanceof Error ? error.message : "paper fill pricing failed");
        }
        const fillNotionalUsd = computeNotionalUsd(sized.quantity, fillPrice);
        return {
          kind: "binance_perp",
          action: "order",
          status: "paper_fill",
          broadcast: false,
          fill: {
            symbol: request.symbol,
            side: request.side,
            type: request.type,
            quantity: sized.quantity,
            markPrice: mark.markPrice,
            fillPrice,
            notionalUsd: fillNotionalUsd,
            slippageBps: request.slippageBps,
            reduceOnly: request.reduceOnly,
            leverage: request.leverage,
            marginType: "ISOLATED",
            ...(request.timeInForce ? { timeInForce: request.timeInForce } : {}),
            ...(request.newClientOrderId ? { newClientOrderId: request.newClientOrderId } : {}),
          },
          reason: BINANCE_PERP_PAPER_ORDER_REASON,
        };
      }
      const wireOrder = {
        symbol: request.symbol,
        side: request.side,
        type: request.type,
        quantity: sized.quantity,
        ...(sized.price !== null ? { price: sized.price } : {}),
        ...(request.timeInForce ? { timeInForce: request.timeInForce } : {}),
        reduceOnly: request.reduceOnly,
        ...(request.newClientOrderId ? { newClientOrderId: request.newClientOrderId } : {}),
      };
      if (request.mode === "dry_run") {
        return {
          kind: "binance_perp",
          action: "order",
          status: "would_send",
          broadcast: false,
          order: {
            ...wireOrder,
            leverage: request.leverage,
            marginType: "ISOLATED" as const,
            markPrice: mark.markPrice,
            notionalUsd: sized.notionalUsd,
          },
          reason: `dry_run: would place ${request.type} ${request.side} ${sized.quantity} ${request.symbol}${sized.price ? ` @ ${sized.price}` : ""} (notional ~${sized.notionalUsd} USDT${request.reduceOnly ? ", reduceOnly" : `, ISOLATED ${request.leverage}x`})`,
        };
      }
      await client.assertOneWayMode();
      let margin = null;
      let leverage = null;
      if (!request.reduceOnly) {
        margin = await client.setMarginType(request.symbol, "ISOLATED");
        leverage = await client.setLeverage(request.symbol, request.leverage);
      }
      const order = await client.placeOrder(wireOrder);
      return {
        kind: "binance_perp",
        action: "order",
        status: "sent",
        broadcast: true,
        order,
        ...(margin ? { margin } : {}),
        ...(leverage ? { leverage } : {}),
      };
    }
    case "algo_order": {
      const blocked = gateWrite(request.mode, deps);
      if (blocked) return skip("algo_order", blocked);
      let filters: SymbolFilters;
      try {
        filters = await client.symbolFilters(request.symbol);
      } catch (error) {
        return skip("algo_order", error instanceof Error ? error.message : `${request.symbol} filters unavailable`);
      }
      const statusErr = checkTradingStatus(filters);
      if (statusErr) return skip("algo_order", statusErr);
      const mark = request.notionalUsd !== undefined ? await client.markPrice(request.symbol) : null;
      let sized;
      try {
        sized = sizeAlgoOrder({
          filters,
          side: request.side,
          type: request.type,
          triggerPrice: request.triggerPrice,
          quantity: request.quantity,
          notionalUsd: request.notionalUsd,
          markPrice: mark?.markPrice,
        });
      } catch (error) {
        return skip("algo_order", error instanceof Error ? error.message : "algo order sizing failed");
      }
      const plan = {
        algoType: "CONDITIONAL" as const,
        symbol: request.symbol,
        side: request.side,
        type: request.type,
        triggerPrice: sized.triggerPrice,
        quantity: sized.quantity,
        workingType: "MARK_PRICE" as const,
        reduceOnly: true as const,
        notionalUsd: sized.notionalUsd,
        ...(request.clientAlgoId ? { clientAlgoId: request.clientAlgoId } : {}),
      };
      if (request.mode === "paper") {
        return { kind: "binance_perp", action: "algo_order", status: "paper_algo", broadcast: false, algoOrder: plan, reason: BINANCE_PERP_PAPER_ALGO_REASON };
      }
      if (request.mode === "dry_run") {
        return {
          kind: "binance_perp",
          action: "algo_order",
          status: "would_send",
          broadcast: false,
          algoOrder: plan,
          reason: `dry_run: would place reduce-only ${request.type} ${request.side} ${sized.quantity} ${request.symbol} trigger ${sized.triggerPrice} (MARK_PRICE)`,
        };
      }
      await client.assertOneWayMode();
      const algoOrder = await client.placeAlgoOrder({
        symbol: request.symbol,
        side: request.side,
        type: request.type,
        triggerPrice: sized.triggerPrice,
        quantity: sized.quantity,
        reduceOnly: true,
        ...(request.clientAlgoId ? { clientAlgoId: request.clientAlgoId } : {}),
      });
      return { kind: "binance_perp", action: "algo_order", status: "sent", broadcast: true, algoOrder };
    }
    case "cancel": {
      const blocked = gateWrite(request.mode, deps);
      if (blocked) return skip("cancel", blocked);
      if (request.mode !== "live") {
        try {
          await client.symbolFilters(request.symbol);
        } catch (error) {
          return skip("cancel", error instanceof Error ? error.message : `${request.symbol} filters unavailable`);
        }
      }
      const target = {
        symbol: request.symbol,
        ...(request.orderId !== undefined ? { orderId: request.orderId } : {}),
        ...(request.origClientOrderId !== undefined ? { origClientOrderId: request.origClientOrderId } : {}),
      };
      if (request.mode === "paper") {
        return { kind: "binance_perp", action: "cancel", status: "paper_cancel", broadcast: false, cancel: target, reason: BINANCE_PERP_PAPER_CANCEL_REASON };
      }
      if (request.mode === "dry_run") {
        return { kind: "binance_perp", action: "cancel", status: "would_send", broadcast: false, cancel: target, reason: `dry_run: would cancel order on ${request.symbol}` };
      }
      const cancelled = await client.cancelOrder(target);
      return { kind: "binance_perp", action: "cancel", status: "sent", broadcast: true, cancel: cancelled };
    }
    case "cancel_algo": {
      const blocked = gateWrite(request.mode, deps);
      if (blocked) return skip("cancel_algo", blocked);
      if (request.mode !== "live" && request.symbol) {
        try {
          await client.symbolFilters(request.symbol);
        } catch (error) {
          return skip("cancel_algo", error instanceof Error ? error.message : `${request.symbol} filters unavailable`);
        }
      }
      const target = {
        ...(request.symbol ? { symbol: request.symbol } : {}),
        ...(request.algoId !== undefined ? { algoId: request.algoId } : {}),
        ...(request.clientAlgoId !== undefined ? { clientAlgoId: request.clientAlgoId } : {}),
      };
      if (request.mode === "paper") {
        return { kind: "binance_perp", action: "cancel_algo", status: "paper_cancel", broadcast: false, cancel: target, reason: BINANCE_PERP_PAPER_CANCEL_REASON };
      }
      if (request.mode === "dry_run") {
        return { kind: "binance_perp", action: "cancel_algo", status: "would_send", broadcast: false, cancel: target, reason: "dry_run: would cancel Binance Futures algo order" };
      }
      const cancelled = await client.cancelAlgoOrder({
        ...(request.algoId !== undefined ? { algoId: request.algoId } : {}),
        ...(request.clientAlgoId !== undefined ? { clientAlgoId: request.clientAlgoId } : {}),
      });
      return { kind: "binance_perp", action: "cancel_algo", status: "sent", broadcast: true, cancel: cancelled };
    }
  }
}

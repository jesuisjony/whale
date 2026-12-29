import { hostedBinance } from "../src/executor-server/hosted-binance.js";
import { hostedBinanceArgs } from "../src/hosted-binance.js";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  applySlippagePrice,
  BinanceApiError,
  BINANCE_PERP_CREDS_REASON,
  BINANCE_PERP_LIVE_GATE_REASON,
  BINANCE_PERP_PAPER_ORDER_REASON,
  createBinanceFuturesClient,
  floorToStep,
  parseBinancePerp,
  roundPriceToTick,
  signQuery,
  sizeAlgoOrder,
  sizeOrder,
  type SymbolFilters,
} from "../src/binance-futures/index.js";
import { configSecrets, loadConfig } from "../src/config.js";
import { loadGatewayConfig } from "../src/gateway/config.js";
import { createHandler } from "../src/mcp-server.js";

const API_KEY = "test-key";
const API_SECRET = "test-secret";

type RecordedRequest = {
  method: string;
  path: string;
  query: Record<string, string>;
  apiKey: string | undefined;
};

type MockServerOptions = {
  partialQty?: string;
  submission?: "disconnect" | "timeout";
  algoStatus?: string | null;
  dualSidePosition?: boolean;
  alreadyIsolated?: boolean;
  markPrice?: string;
  symbolStatus?: string;
  errorOnPath?: { path: string; status: number; code: number; msg: string };
};

async function startMockBinance(opts: MockServerOptions = {}) {
  const calls: RecordedRequest[] = [];
  const state = {
    dualSidePosition: opts.dualSidePosition ?? false,
    alreadyIsolated: opts.alreadyIsolated ?? false,
    markPrice: opts.markPrice ?? "100.50",
    symbolStatus: opts.symbolStatus ?? "TRADING",
    errorOnPath: opts.errorOnPath ?? null,
    nextOrderId: 9001,
    nextAlgoId: 7001,
  };

  const orders = new Map<string, unknown>();
  const server = createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const path = parsed.pathname;
    const query = Object.fromEntries(parsed.searchParams.entries());
    const apiKey = typeof req.headers["x-mbx-apikey"] === "string" ? req.headers["x-mbx-apikey"] : undefined;
    calls.push({ method, path, query, apiKey });

    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (state.errorOnPath && path === state.errorOnPath.path) {
      return reply(state.errorOnPath.status, { code: state.errorOnPath.code, msg: state.errorOnPath.msg });
    }

    const isSigned = path !== "/fapi/v1/exchangeInfo" && path !== "/fapi/v1/premiumIndex";
    if (isSigned) {
      if (apiKey !== API_KEY) return reply(401, { code: -2015, msg: "Invalid API-key, IP, or permissions for action" });
      const rawQuery = parsed.search.slice(1);
      const sigIdx = rawQuery.lastIndexOf("&signature=");
      if (sigIdx === -1) return reply(400, { code: -1022, msg: "Signature for this request is not valid." });
      const payload = rawQuery.slice(0, sigIdx);
      const sig = rawQuery.slice(sigIdx + "&signature=".length);
      const expected = createHmac("sha256", API_SECRET).update(payload).digest("hex");
      if (sig !== expected) return reply(400, { code: -1022, msg: "Signature for this request is not valid." });
    }

    if (method === "GET" && path === "/fapi/v1/exchangeInfo") {
      return reply(200, {
        symbols: [
          {
            symbol: "SOLUSDT",
            status: state.symbolStatus,
            contractType: "PERPETUAL",
            pricePrecision: 3,
            quantityPrecision: 2,
            filters: [
              { filterType: "PRICE_FILTER", minPrice: "0.01", maxPrice: "100000", tickSize: "0.01" },
              { filterType: "LOT_SIZE", minQty: "0.1", maxQty: "10000", stepSize: "0.1" },
              { filterType: "MARKET_LOT_SIZE", minQty: "0.1", maxQty: "5000", stepSize: "0.1" },
              { filterType: "MIN_NOTIONAL", notional: "5" },
            ],
          },
          {
            symbol: "BTCUSDT",
            status: "TRADING",
            contractType: "PERPETUAL",
            pricePrecision: 1,
            quantityPrecision: 3,
            filters: [
              { filterType: "PRICE_FILTER", minPrice: "1", maxPrice: "1000000", tickSize: "0.1" },
              { filterType: "LOT_SIZE", minQty: "0.001", maxQty: "1000", stepSize: "0.001" },
              { filterType: "MIN_NOTIONAL", notional: "100" },
            ],
          },
        ],
      });
    }

    if (method === "GET" && path === "/fapi/v1/premiumIndex") {
      return reply(200, {
        symbol: query.symbol ?? "SOLUSDT",
        markPrice: state.markPrice,
        indexPrice: "100.45",
        lastFundingRate: "0.0001",
        nextFundingTime: 1_765_497_600_000,
        time: 1_765_490_000_000,
      });
    }

    if (method === "GET" && path === "/fapi/v1/positionSide/dual") {
      return reply(200, { dualSidePosition: state.dualSidePosition });
    }

    if (method === "GET" && path === "/fapi/v2/positionRisk") {
      return reply(200, [
        {
          symbol: query.symbol ?? "SOLUSDT",
          positionAmt: "-2.5",
          entryPrice: "101.20",
          markPrice: state.markPrice,
          unRealizedProfit: "1.75",
          liquidationPrice: "198.40",
          leverage: "1",
          marginType: "isolated",
          isolatedMargin: "254.75",
          positionSide: "BOTH",
          notional: "-251.25",
          updateTime: 1_765_490_000_000,
        },
      ]);
    }

    if (method === "GET" && path === "/fapi/v1/openOrders") {
      return reply(200, [
        {
          orderId: 5001,
          symbol: query.symbol ?? "SOLUSDT",
          status: "NEW",
          clientOrderId: "entry-1",
          price: "105.00",
          avgPrice: "0",
          origQty: "1.0",
          executedQty: "0",
          cumQuote: "0",
          timeInForce: "GTC",
          type: "LIMIT",
          reduceOnly: false,
          side: "SELL",
          stopPrice: "0",
          workingType: "CONTRACT_PRICE",
          updateTime: 1_765_490_000_000,
        },
      ]);
    }

    if (method === "GET" && path === "/fapi/v1/openAlgoOrders") {
      return reply(200, [
        {
          algoId: 7001,
          clientAlgoId: "sl-1",
          algoType: "CONDITIONAL",
          orderType: "STOP_MARKET",
          symbol: query.symbol ?? "SOLUSDT",
          side: "BUY",
          positionSide: "BOTH",
          quantity: "2.5",
          algoStatus: "NEW",
          triggerPrice: "110.00",
          workingType: "MARK_PRICE",
          reduceOnly: true,
          createTime: 1_765_490_000_000,
          updateTime: 1_765_490_000_000,
        },
      ]);
    }

    if (method === "GET" && path === "/fapi/v1/userTrades") {
      return reply(200, [
        {
          id: 88001,
          symbol: query.symbol ?? "SOLUSDT",
          orderId: Number(query.orderId ?? 5002),
          side: "BUY",
          price: "96.40",
          qty: "2.5",
          realizedPnl: "12.00",
          quoteQty: "241.00",
          commission: "0.0964",
          commissionAsset: "USDT",
          time: 1_765_490_500_000,
          buyer: true,
          maker: false,
          positionSide: "BOTH",
        },
      ]);
    }

    if (method === "GET" && path === "/fapi/v1/order") {
      if (query.origClientOrderId && orders.has(query.origClientOrderId)) {
        return reply(200, orders.get(query.origClientOrderId));
      }
      if (opts.submission === "timeout") return reply(400, { code: -2013, msg: "Order does not exist" });
      return reply(200, {
        orderId: Number(query.orderId ?? 5001),
        symbol: query.symbol ?? "SOLUSDT",
        status: "FILLED",
        clientOrderId: query.origClientOrderId ?? "entry-1",
        price: "100.50",
        avgPrice: "100.50",
        origQty: "2.5",
        executedQty: "2.5",
        cumQuote: "251.25",
        timeInForce: "GTC",
        type: "MARKET",
        reduceOnly: false,
        side: "SELL",
        stopPrice: "0",
        workingType: "CONTRACT_PRICE",
        updateTime: 1_765_490_000_000,
      });
    }

    if (method === "POST" && path === "/fapi/v1/marginType") {
      if (state.alreadyIsolated) return reply(400, { code: -4046, msg: "No need to change margin type." });
      return reply(200, { code: 200, msg: "success" });
    }

    if (method === "POST" && path === "/fapi/v1/leverage") {
      return reply(200, { symbol: query.symbol, leverage: Number(query.leverage), maxNotionalValue: "1000000" });
    }

    if (method === "POST" && path === "/fapi/v1/order") {
      const orderId = state.nextOrderId++;
      const filled = query.type === "MARKET" && query.newOrderRespType === "RESULT";
      if (opts.submission === "timeout") return reply(503, { code: -1007, msg: "Execution status unknown" });
      const executedQty = opts.partialQty ?? (filled ? query.quantity : "0");
      const order = {
        orderId,
        symbol: query.symbol,
        status: opts.partialQty ? "PARTIALLY_FILLED" : filled ? "FILLED" : "NEW",
        clientOrderId: query.newClientOrderId ?? `cid-${orderId}`,
        price: query.price ?? "0",
        avgPrice: filled ? state.markPrice : "0",
        origQty: query.quantity,
        executedQty,
        cumQuote: String(Number(executedQty) * Number(state.markPrice)),
        timeInForce: query.timeInForce ?? "GTC",
        type: query.type,
        reduceOnly: query.reduceOnly === "true",
        side: query.side,
        updateTime: 1_765_490_100_000,
      };
      orders.set(order.clientOrderId, order);
      if (opts.submission === "disconnect") return res.destroy();
      return reply(200, order);
    }

    if (method === "POST" && path === "/fapi/v1/algoOrder") {
      const algoId = state.nextAlgoId++;
      return reply(200, {
        algoId,
        clientAlgoId: query.clientAlgoId ?? `algo-${algoId}`,
        algoType: query.algoType,
        orderType: query.type,
        symbol: query.symbol,
        side: query.side,
        quantity: query.quantity,
        algoStatus: opts.algoStatus === null ? undefined : opts.algoStatus ?? "NEW",
        triggerPrice: query.triggerPrice,
        workingType: query.workingType,
        reduceOnly: query.reduceOnly === "true",
        createTime: 1_765_490_100_000,
        updateTime: 1_765_490_100_000,
      });
    }

    if (method === "DELETE" && path === "/fapi/v1/order") {
      if (query.origClientOrderId && orders.has(query.origClientOrderId)) {
        return reply(200, orders.get(query.origClientOrderId));
      }
      if (opts.submission === "timeout") return reply(400, { code: -2013, msg: "Order does not exist" });
      return reply(200, {
        orderId: Number(query.orderId ?? 5001),
        symbol: query.symbol,
        status: "CANCELED",
        clientOrderId: query.origClientOrderId ?? "entry-1",
        origQty: "1.0",
        executedQty: "0",
        price: "105.00",
        side: "SELL",
        type: "LIMIT",
        updateTime: 1_765_490_200_000,
      });
    }

    if (method === "DELETE" && path === "/fapi/v1/algoOrder") {
      return reply(200, {
        algoId: Number(query.algoId ?? 7001),
        clientAlgoId: query.clientAlgoId ?? "sl-1",
        code: "200",
        msg: "success",
      });
    }

    return reply(404, { code: -1000, msg: `unhandled ${method} ${path}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    calls,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function callBinanceTool(env: Record<string, string>, args: Record<string, unknown>) {
  const handle = createHandler({
    executorUrl: "http://executor",
    executorAuthToken: null,
    env,
  });
  const reply = (await handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "binance_perp", arguments: args },
  })) as { result: { isError?: boolean; content: { text: string }[] } };
  if (reply.result.isError) return { isError: true as const, text: reply.result.content[0]?.text ?? "" };
  return { isError: false as const, value: JSON.parse(reply.result.content[0]?.text ?? "") as Record<string, unknown> };
}

test("decimal rounding, slippage, and order sizing enforce Binance tickSize, stepSize, minQty, and minNotional", () => {
  assert.equal(floorToStep("1.239", "0.1"), "1.2");
  assert.equal(floorToStep("0.00999", "0.001"), "0.009");
  assert.equal(roundPriceToTick("100.126", "0.01", "floor"), "100.12");
  assert.equal(roundPriceToTick("100.121", "0.01", "ceil"), "100.13");
  assert.equal(roundPriceToTick("100.126", "0.01", "nearest"), "100.13");
  assert.equal(applySlippagePrice(100, "BUY", 50, "0.01"), "100.5");
  assert.equal(applySlippagePrice(100, "SELL", 50, "0.01"), "99.5");
  assert.throws(() => applySlippagePrice(0.01, "SELL", 1, "0.01"), /rounds to zero/);

  const microParsed = parseBinancePerp({
    action: "order",
    symbol: "SOLUSDT",
    side: "BUY",
    type: "LIMIT",
    price: 0.00000015,
    quantity: 1000,
  });
  assert.equal(microParsed.action, "order");
  if (microParsed.action === "order") assert.equal(microParsed.price, "0.00000015");

  const filters: SymbolFilters = {
    symbol: "SOLUSDT",
    status: "TRADING",
    contractType: "PERPETUAL",
    pricePrecision: 3,
    quantityPrecision: 2,
    tickSize: "0.01",
    minPrice: "0.01",
    maxPrice: "100000",
    stepSize: "0.1",
    minQty: "0.1",
    maxQty: "10000",
    marketStepSize: "0.1",
    marketMinQty: "0.1",
    marketMaxQty: "5000",
    minNotional: 5,
  };

  const sizedMarket = sizeOrder({ filters, side: "SELL", type: "MARKET", notionalUsd: 55, markPrice: 100.5, reduceOnly: false });
  assert.equal(sizedMarket.quantity, "0.5");
  assert.equal(sizedMarket.price, null);
  assert.equal(sizedMarket.notionalUsd, 50.25);

  const sizedLimitBuy = sizeOrder({ filters, side: "BUY", type: "LIMIT", quantity: "0.29", price: "99.999", markPrice: 100.5, reduceOnly: false });
  assert.equal(sizedLimitBuy.quantity, "0.2");
  assert.equal(sizedLimitBuy.price, "99.99");

  const sizedLimitSell = sizeOrder({ filters, side: "SELL", type: "LIMIT", quantity: "0.29", price: "101.001", markPrice: 100.5, reduceOnly: false });
  assert.equal(sizedLimitSell.price, "101.01");

  assert.throws(
    () => sizeOrder({ filters, side: "BUY", type: "MARKET", quantity: "0.04", markPrice: 100, reduceOnly: false }),
    /rounded quantity for SOLUSDT is zero/,
  );

  assert.throws(
    () => sizeOrder({ filters, side: "BUY", type: "LIMIT", quantity: "0.1", price: "40", markPrice: 40, reduceOnly: false }),
    /below minNotional 5 USDT/,
  );

  const dustClose = sizeOrder({ filters, side: "BUY", type: "LIMIT", quantity: "0.1", price: "40", markPrice: 40, reduceOnly: true });
  assert.equal(dustClose.quantity, "0.1");

  const slBuy = sizeAlgoOrder({ filters, side: "BUY", type: "STOP_MARKET", triggerPrice: "100.004", quantity: "1.29" });
  assert.equal(slBuy.triggerPrice, "100.01");
  assert.equal(slBuy.quantity, "1.2");

  const slSell = sizeAlgoOrder({ filters, side: "SELL", type: "STOP_MARKET", triggerPrice: "99.996", quantity: "1.29" });
  assert.equal(slSell.triggerPrice, "99.99");

  const tpBuy = sizeAlgoOrder({ filters, side: "BUY", type: "TAKE_PROFIT_MARKET", triggerPrice: "89.996", quantity: "1.29" });
  assert.equal(tpBuy.triggerPrice, "89.99");

  const tpSell = sizeAlgoOrder({ filters, side: "SELL", type: "TAKE_PROFIT_MARKET", triggerPrice: "110.004", quantity: "1.29" });
  assert.equal(tpSell.triggerPrice, "110.01");
});

test("HMAC-SHA256 query signing matches expected digest and redacts secrets on error", async () => {
  const signed = signQuery({ symbol: "SOLUSDT", side: "SELL" }, "secret123", 1_700_000_000_000, 5_000);
  const expectedBase = "symbol=SOLUSDT&side=SELL&recvWindow=5000&timestamp=1700000000000";
  const expectedSig = createHmac("sha256", "secret123").update(expectedBase).digest("hex");
  assert.equal(signed, `${expectedBase}&signature=${expectedSig}`);

  const mock = await startMockBinance({
    errorOnPath: { path: "/fapi/v1/positionSide/dual", status: 400, code: -1000, msg: `leaked ${API_SECRET} and ${API_KEY}` },
  });
  try {
    const client = createBinanceFuturesClient({ baseUrl: mock.url, apiKey: API_KEY, apiSecret: API_SECRET });
    await assert.rejects(
      () => client.positionMode(),
      (err: unknown) => {
        assert.ok(err instanceof BinanceApiError);
        assert.equal(err.message.includes(API_SECRET), false);
        assert.equal(err.message.includes(API_KEY), false);
        assert.match(err.message, /\[redacted\]/);
        return true;
      },
    );
  } finally {
    await mock.close();
  }
});

test("signed venue requests never replay redirects or expose transport and decoding errors", async () => {
  for (const failure of ["redirect", "transport", "invalid JSON"]) {
    let calls = 0;
    const client = createBinanceFuturesClient({
      apiKey: API_KEY,
      apiSecret: API_SECRET,
      fetchImpl: async (url) => {
        calls++;
        if (failure === "redirect") return new Response(null, { status: 307, headers: { location: "/other" } });
        if (failure === "transport") throw new Error(`${url} ${API_KEY} ${API_SECRET}`);
        return new Response(API_SECRET);
      },
    });
    await assert.rejects(
      client.placeOrder({ symbol: "SOLUSDT", side: "SELL", type: "MARKET", quantity: "1" }),
      { message: "Binance Futures POST /fapi/v1/order failed without a readable response" },
    );
    assert.equal(calls, 1);
  }
});

test("config redacts Binance credentials and gateway refuses to boot with them", () => {
  const config = loadConfig({ BINANCE_FUTURES_API_KEY: API_KEY, BINANCE_FUTURES_API_SECRET: API_SECRET });
  const secrets = configSecrets(config);
  assert.equal(secrets.includes(API_KEY), true);
  assert.equal(secrets.includes(API_SECRET), true);

  assert.throws(
    () =>
      loadGatewayConfig({
        GATEWAY_PUBLIC_URL: "http://localhost:8080",
        DATABASE_URL: "postgres://localhost/test",
        GOOGLE_CLIENT_ID: "test.apps.googleusercontent.com",
        GOOGLE_CLIENT_SECRET: "secret",
        GATEWAY_SECRET: Buffer.alloc(32, 1).toString("base64url"),
        BINANCE_FUTURES_API_KEY: API_KEY,
      }),
    /BINANCE_FUTURES_API_KEY belongs to the executor/,
  );
});

test("read-only info actions work through binance_perp MCP tool", async () => {
  const mock = await startMockBinance();
  const env = {
    BINANCE_FUTURES_API_URL: mock.url,
    BINANCE_FUTURES_API_KEY: API_KEY,
    BINANCE_FUTURES_API_SECRET: API_SECRET,
  };
  try {
    const info = await callBinanceTool({ BINANCE_FUTURES_API_URL: mock.url }, { action: "exchange_info", symbol: "SOLUSDT" });
    assert.equal(info.isError, false);
    assert.equal((info.value.filters as SymbolFilters).tickSize, "0.01");
    assert.equal((info.value.filters as SymbolFilters).stepSize, "0.1");
    assert.equal((info.value.filters as SymbolFilters).minNotional, 5);

    const mark = await callBinanceTool({ BINANCE_FUTURES_API_URL: mock.url }, { action: "mark_price", symbol: "SOLUSDT" });
    assert.equal(mark.isError, false);
    assert.equal((mark.value.mark as { markPrice: number }).markPrice, 100.5);

    const missingCreds = await callBinanceTool({ BINANCE_FUTURES_API_URL: mock.url }, { action: "position_risk", symbol: "SOLUSDT" });
    assert.equal(missingCreds.isError, false);
    assert.equal(missingCreds.value.status, "skipped");
    assert.equal(missingCreds.value.reason, BINANCE_PERP_CREDS_REASON);

    const risk = await callBinanceTool(env, { action: "position_risk", symbol: "SOLUSDT" });
    assert.equal(risk.isError, false);
    assert.equal((risk.value.positions as { positionAmt: string }[])[0]?.positionAmt, "-2.5");

    const open = await callBinanceTool(env, { action: "open_orders", symbol: "SOLUSDT" });
    assert.equal(open.isError, false);
    assert.equal((open.value.orders as { clientOrderId: string }[])[0]?.clientOrderId, "entry-1");

    const openAlgo = await callBinanceTool(env, { action: "open_algo_orders", symbol: "SOLUSDT" });
    assert.equal(openAlgo.isError, false);
    assert.equal((openAlgo.value.orders as { workingType: string }[])[0]?.workingType, "MARK_PRICE");

    const trades = await callBinanceTool(env, { action: "user_trades", symbol: "SOLUSDT", orderId: 5002 });
    assert.equal(trades.isError, false);
    assert.equal((trades.value.trades as { price: string }[])[0]?.price, "96.40");

    const lookup = await callBinanceTool(env, { action: "get_order", symbol: "SOLUSDT", origClientOrderId: "entry-1" });
    assert.equal(lookup.isError, false);
    assert.equal((lookup.value.order as { clientOrderId: string }).clientOrderId, "entry-1");
  } finally {
    await mock.close();
  }
});

test("default dry_run and stateless paper mode require no credentials, keep no ledger, and never broadcast", async () => {
  const mock = await startMockBinance();
  const env = { BINANCE_FUTURES_API_URL: mock.url, WHALE_BROADCAST: "true" };
  try {
    const dryMarket = await callBinanceTool(env, {
      action: "order",
      symbol: "SOLUSDT",
      side: "SELL",
      type: "MARKET",
      notionalUsd: 250,
    });
    assert.equal(dryMarket.isError, false);
    assert.equal(dryMarket.value.status, "would_send");
    assert.equal(dryMarket.value.broadcast, false);
    assert.equal((dryMarket.value.order as { quantity: string }).quantity, "2.4");
    assert.equal((dryMarket.value.order as { leverage: number }).leverage, 1);

    const paperMarket = await callBinanceTool(env, {
      action: "order",
      mode: "paper",
      symbol: "SOLUSDT",
      side: "SELL",
      type: "MARKET",
      notionalUsd: 250,
      slippageBps: 50,
    });
    assert.equal(paperMarket.isError, false);
    assert.equal(paperMarket.value.status, "paper_fill");
    assert.equal(paperMarket.value.broadcast, false);
    assert.equal(paperMarket.value.reason, BINANCE_PERP_PAPER_ORDER_REASON);
    const fill = paperMarket.value.fill as { quantity: string; markPrice: number; fillPrice: string; slippageBps: number };
    assert.equal(fill.quantity, "2.4");
    assert.equal(fill.markPrice, 100.5);
    assert.equal(fill.fillPrice, "99.99");
    assert.equal(fill.slippageBps, 50);

    const paperUnderMin = await callBinanceTool(env, {
      action: "order",
      mode: "paper",
      symbol: "BTCUSDT",
      side: "BUY",
      type: "MARKET",
      notionalUsd: 50,
    });
    assert.equal(paperUnderMin.isError, false);
    assert.equal(paperUnderMin.value.status, "skipped");
    assert.match(String(paperUnderMin.value.reason), /below minNotional 100 USDT/);

    const paperAlgo = await callBinanceTool(env, {
      action: "algo_order",
      mode: "paper",
      symbol: "SOLUSDT",
      side: "BUY",
      type: "STOP_MARKET",
      triggerPrice: "110.126",
      quantity: "2.49",
      clientAlgoId: "sl-paper",
    });
    assert.equal(paperAlgo.isError, false);
    assert.equal(paperAlgo.value.status, "paper_algo");
    assert.equal((paperAlgo.value.algoOrder as { workingType: string }).workingType, "MARK_PRICE");
    assert.equal((paperAlgo.value.algoOrder as { reduceOnly: boolean }).reduceOnly, true);
    assert.equal((paperAlgo.value.algoOrder as { triggerPrice: string }).triggerPrice, "110.13");

    const paperCancel = await callBinanceTool(env, { action: "cancel", mode: "paper", symbol: "SOLUSDT", orderId: 5001 });
    assert.equal(paperCancel.isError, false);
    assert.equal(paperCancel.value.status, "paper_cancel");

    assert.equal(mock.calls.every((call) => call.method === "GET"), true);
  } finally {
    await mock.close();
  }
});

test("live mode is gated behind WHALE_BROADCAST=true and refuses Hedge Mode before placing orders", async () => {
  const mock = await startMockBinance({ dualSidePosition: true });
  try {
    const gated = await callBinanceTool(
      { BINANCE_FUTURES_API_URL: mock.url, BINANCE_FUTURES_API_KEY: API_KEY, BINANCE_FUTURES_API_SECRET: API_SECRET },
      { action: "order", mode: "live", symbol: "SOLUSDT", side: "SELL", type: "MARKET", notionalUsd: 50 },
    );
    assert.equal(gated.isError, false);
    assert.equal(gated.value.status, "skipped");
    assert.equal(gated.value.broadcast, false);
    assert.equal(gated.value.reason, BINANCE_PERP_LIVE_GATE_REASON);
    assert.equal(mock.calls.length, 0);

    const hedgeRefused = await callBinanceTool(
      {
        BINANCE_FUTURES_API_URL: mock.url,
        BINANCE_FUTURES_API_KEY: API_KEY,
        BINANCE_FUTURES_API_SECRET: API_SECRET,
        WHALE_BROADCAST: "true",
      },
      { action: "order", mode: "live", symbol: "SOLUSDT", side: "SELL", type: "MARKET", notionalUsd: 50 },
    );
    assert.equal(hedgeRefused.isError, true);
    assert.match(hedgeRefused.text, /Hedge Mode/);
    assert.equal(mock.calls.some((call) => call.method === "POST"), false);
  } finally {
    await mock.close();
  }
});

test("live mode executes one-way check, isolated margin (-4046 safe), 1x leverage, MARKET/LIMIT, reduceOnly, algo SL/TP, and cancel", async () => {
  const mock = await startMockBinance({ dualSidePosition: false, alreadyIsolated: true });
  const env = {
    BINANCE_FUTURES_API_URL: mock.url,
    BINANCE_FUTURES_API_KEY: API_KEY,
    BINANCE_FUTURES_API_SECRET: API_SECRET,
    WHALE_BROADCAST: "true",
  };
  try {
    const market = await callBinanceTool(env, {
      action: "order",
      mode: "live",
      symbol: "SOLUSDT",
      side: "SELL",
      type: "MARKET",
      notionalUsd: 250,
      newClientOrderId: "short-entry-1",
    });
    assert.equal(market.isError, false);
    assert.equal(market.value.status, "sent");
    assert.equal(market.value.broadcast, true);
    assert.equal((market.value.margin as { alreadySet: boolean }).alreadySet, true);
    assert.equal((market.value.leverage as { leverage: number }).leverage, 1);
    assert.equal((market.value.order as { clientOrderId: string }).clientOrderId, "short-entry-1");

    const postOrderCall = mock.calls.find((call) => call.method === "POST" && call.path === "/fapi/v1/order");
    assert.ok(postOrderCall);
    assert.equal(postOrderCall.query.quantity, "2.4");
    assert.equal(postOrderCall.query.side, "SELL");
    assert.equal(postOrderCall.query.type, "MARKET");
    assert.equal(postOrderCall.query.newOrderRespType, "RESULT");
    assert.equal((market.value.order as { status: string }).status, "FILLED");
    assert.equal((market.value.order as { executedQty: string }).executedQty, "2.4");

    const sl = await callBinanceTool(env, {
      action: "algo_order",
      mode: "live",
      symbol: "SOLUSDT",
      side: "BUY",
      type: "STOP_MARKET",
      triggerPrice: "115.5",
      quantity: "2.4",
      clientAlgoId: "sl-short-1",
    });
    assert.equal(sl.isError, false);
    assert.equal(sl.value.status, "sent");
    const algoCall = mock.calls.find((call) => call.method === "POST" && call.path === "/fapi/v1/algoOrder");
    assert.ok(algoCall);
    assert.equal(algoCall.query.algoType, "CONDITIONAL");
    assert.equal(algoCall.query.type, "STOP_MARKET");
    assert.equal(algoCall.query.workingType, "MARK_PRICE");
    assert.equal(algoCall.query.reduceOnly, "true");
    assert.equal(algoCall.query.clientAlgoId, "sl-short-1");

    const tp = await callBinanceTool(env, {
      action: "algo_order",
      mode: "live",
      symbol: "SOLUSDT",
      side: "BUY",
      type: "TAKE_PROFIT_MARKET",
      triggerPrice: "85.25",
      quantity: "2.4",
      clientAlgoId: "tp-short-1",
    });
    assert.equal(tp.isError, false);
    assert.equal(tp.value.status, "sent");

    const beforeClosePosts = mock.calls.filter((call) => call.path === "/fapi/v1/marginType").length;
    const close = await callBinanceTool(env, {
      action: "order",
      mode: "live",
      symbol: "SOLUSDT",
      side: "BUY",
      type: "LIMIT",
      price: "95.126",
      quantity: "2.4",
      reduceOnly: true,
    });
    assert.equal(close.isError, false);
    assert.equal(close.value.status, "sent");
    assert.equal(mock.calls.filter((call) => call.path === "/fapi/v1/marginType").length, beforeClosePosts);
    const limitCall = mock.calls.filter((call) => call.method === "POST" && call.path === "/fapi/v1/order")[1];
    assert.ok(limitCall);
    assert.equal(limitCall.query.price, "95.12");
    assert.equal(limitCall.query.timeInForce, "GTC");
    assert.equal(limitCall.query.reduceOnly, "true");

    const cancelOrder = await callBinanceTool(env, { action: "cancel", mode: "live", symbol: "SOLUSDT", origClientOrderId: "entry-1" });
    assert.equal(cancelOrder.isError, false);
    assert.equal(cancelOrder.value.status, "sent");

    const cancelAlgo = await callBinanceTool(env, { action: "cancel_algo", mode: "live", algoId: 7001 });
    assert.equal(cancelAlgo.isError, false);
    assert.equal(cancelAlgo.value.status, "sent");

    assert.throws(
      () =>
        parseBinancePerp({
          action: "algo_order",
          symbol: "SOLUSDT",
          side: "BUY",
          type: "STOP_MARKET",
          triggerPrice: "110",
          quantity: "1",
          reduceOnly: false,
        }),
      /algo_order must be reduceOnly: true/,
    );
  } finally {
    await mock.close();
  }
});

function mockVenueEnv(url: string) {
  return {
    BINANCE_FUTURES_API_URL: url,
    BINANCE_FUTURES_API_KEY: API_KEY,
    BINANCE_FUTURES_API_SECRET: API_SECRET,
    WHALE_BROADCAST: "true",
  };
}

const entry = {
  action: "order",
  mode: "live",
  symbol: "SOLUSDT",
  side: "SELL",
  type: "MARKET",
  quantity: "2.5",
  newClientOrderId: "partial-entry",
};

for (const submission of [undefined, "disconnect"] as const) {
  test(`partial fill survives ${submission ? "a lost POST response and signed lookup" : "direct submission"} and restart`, async (t) => {
    const mock = await startMockBinance({ partialQty: "0.7", submission });
    t.after(mock.close);
    const env = mockVenueEnv(mock.url);
    const result = await callBinanceTool(env, entry);
    assert.equal(result.isError, false);
    assert.equal(result.value.status, "sent");
    assert.equal(result.value.broadcast, true);
    const order = result.value.order as Record<string, unknown>;
    assert.equal(order.status, "PARTIALLY_FILLED");
    assert.equal(order.origQty, entry.quantity);
    assert.equal(order.executedQty, "0.7");
    assert.equal(order.avgPrice, mock.state.markPrice);
    const calls = mock.calls.filter((call) => call.path === "/fapi/v1/order");
    assert.deepEqual(calls.map((call) => call.method), submission ? ["POST", "GET"] : ["POST"]);
    if (submission) {
      assert.equal(result.value.recovered, true);
      assert.equal(calls[1]?.query.origClientOrderId, entry.newClientOrderId);
      assert.equal(calls[1]?.query.symbol, entry.symbol);
    }
    const lookup = await callBinanceTool(env, {
      action: "get_order", symbol: entry.symbol, origClientOrderId: entry.newClientOrderId,
    });
    assert.equal(lookup.isError, false);
    assert.deepEqual(lookup.value.order, order);
  });
}

test("a timeout followed by order not found remains unknown without resubmission", async (t) => {
  const mock = await startMockBinance({ submission: "timeout" });
  t.after(mock.close);
  const result = await callBinanceTool(mockVenueEnv(mock.url), entry);
  assert.equal(result.isError, false);
  assert.equal(result.value.status, "unknown");
  assert.equal(result.value.broadcast, true);
  assert.equal(result.value.newClientOrderId, entry.newClientOrderId);
  const calls = mock.calls.filter((call) => call.path === "/fapi/v1/order");
  assert.deepEqual(calls.map((call) => call.method), ["POST", "GET"]);
  assert.equal(calls[1]?.query.origClientOrderId, entry.newClientOrderId);
});

for (const rejection of ["HTTP", "algoStatus"]) {
  test(`protective ${rejection} rejection leaves emergency close to the caller`, async (t) => {
    const mock = await startMockBinance(rejection === "HTTP" ? {
      errorOnPath: { path: "/fapi/v1/algoOrder", status: 400, code: -2021, msg: `echo ${API_KEY} ${API_SECRET}` },
    } : { algoStatus: "REJECTED" });
    t.after(mock.close);
    const env = { ...mockVenueEnv(mock.url), MAX_PERP_LEVERAGE: "1", MAX_USD_PER_TRADE: "10" };
    const stop = await callBinanceTool(env, {
      action: "algo_order", mode: "live", symbol: entry.symbol, side: "BUY",
      type: "STOP_MARKET", quantity: entry.quantity, triggerPrice: "110", clientAlgoId: "protect",
    });
    assert.equal(JSON.stringify(stop).includes(API_KEY), false);
    assert.equal(JSON.stringify(stop).includes(API_SECRET), false);
    assert.equal(stop.isError, false);
    assert.equal(stop.value.status, "rejected");
    assert.equal(stop.value.broadcast, false);
    assert.deepEqual(mock.calls.filter((call) => call.method === "POST").map((call) => call.path), ["/fapi/v1/algoOrder"]);

    const risk = await callBinanceTool(env, { action: "position_risk", symbol: entry.symbol });
    assert.equal(risk.isError, false);
    const [position] = risk.value.positions as { positionAmt: string }[];
    assert.ok(position);
    const quantity = String(Math.abs(Number(position.positionAmt)));
    const close = await callBinanceTool(env, {
      ...entry, side: "BUY", quantity, reduceOnly: true, leverage: 2, newClientOrderId: "flatten",
    });
    assert.equal(close.isError, false);
    assert.equal(close.value.status, "sent");
    const posts = mock.calls.filter((call) => call.method === "POST");
    assert.deepEqual(posts.map((call) => call.path), ["/fapi/v1/algoOrder", "/fapi/v1/order"]);
    assert.equal(posts[1]?.query.reduceOnly, "true");
    assert.equal(posts[1]?.query.side, "BUY");
    assert.equal(posts[1]?.query.quantity, quantity);
  });
}

test("missing protective status cannot confirm protection", async (t) => {
  const mock = await startMockBinance({ algoStatus: null });
  t.after(mock.close);
  const result = await callBinanceTool(mockVenueEnv(mock.url), {
    action: "algo_order", mode: "live", symbol: entry.symbol, side: "BUY",
    type: "STOP_MARKET", quantity: entry.quantity, triggerPrice: "110",
  });
  assert.equal(result.isError, false);
  assert.equal(result.value.status, "unknown");
  assert.equal(result.value.broadcast, true);
  const posts = mock.calls.filter((call) => call.method === "POST");
  assert.equal(posts.length, 1);
  assert.ok(posts[0]?.query.clientAlgoId);
  assert.equal(result.value.clientAlgoId, posts[0].query.clientAlgoId);
});

test("hosted Binance previews and paper fills use only public reads even with broadcast enabled", async (t) => {
  const mock = await startMockBinance();
  t.after(mock.close);
  const env = { ...mockVenueEnv(mock.url), BINANCE_FUTURES_WALLET_ID: "owner" };
  const order = { action: "order", symbol: "SOLUSDT", side: "SELL", type: "MARKET", notionalUsd: 250, slippageBps: 50, reduceOnly: false, newClientOrderId: "lee-open" };
  for (const bad of [{ mode: "live" }, { walletId: "other" }, { quantity: "1" }, { side: undefined }]) {
    assert.equal(hostedBinanceArgs.safeParse({ ...order, ...bad }).success, false);
  }
  const preview = await hostedBinance(hostedBinanceArgs.parse(order), "owner", env) as Record<string, unknown>;
  assert.equal(preview.status, "would_send");
  assert.equal(preview.broadcast, false);
  const paper = await hostedBinance(hostedBinanceArgs.parse({ ...order, mode: "paper" }), "other", env) as Record<string, unknown>;
  assert.equal(paper.status, "paper_fill");
  assert.equal(paper.broadcast, false);
  const fill = paper.fill as Record<string, unknown>;
  assert.equal(fill.quantity, "2.4");
  assert.equal(fill.fillPrice, "99.99");
  assert.equal(fill.newClientOrderId, order.newClientOrderId);
  assert.ok(mock.calls.every((call) => call.method === "GET" && !call.apiKey && !call.query.signature));
});

test("hosted Binance uses executor credentials only for the bound account", async (t) => {
  const mock = await startMockBinance();
  t.after(mock.close);
  const env = { ...mockVenueEnv(mock.url), BINANCE_FUTURES_WALLET_ID: "owner" };
  const input = hostedBinanceArgs.parse({ action: "position_mode" });
  const other = await hostedBinance(input, "other", env) as Record<string, unknown>;
  assert.equal(other.status, "skipped");
  assert.equal(other.broadcast, false);
  const missing = await hostedBinance(input, "owner", { BINANCE_FUTURES_WALLET_ID: "owner" }) as Record<string, unknown>;
  assert.equal(missing.status, "skipped");
  assert.equal(missing.reason, BINANCE_PERP_CREDS_REASON);
  assert.equal(mock.calls.length, 0);
  const result = await hostedBinance(input, "owner", env) as Record<string, unknown>;
  assert.equal(result.status, "ok");
  assert.equal(result.oneWay, true);
  assert.equal(mock.calls.length, 1);
});

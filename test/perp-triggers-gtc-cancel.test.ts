import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { broadcastRoute } from "../src/broadcast.js";
import { loadConfig } from "../src/config.js";
import type { HyperliquidMarket } from "../src/domain.js";
import { execute, resetExecutorState, type ExecutorDeps, type SendRequest } from "../src/executor.js";
import { hyperOrder } from "../src/executor/hypercore-market.js";
import { agentTypedData, buildCancel, buildOrder, buildTriggerOrder, readExchangeResponse, type HyperliquidAction, type OrderAction, type PerpPosition } from "../src/hyperliquid.js";
import type { HyperMarket } from "../src/hyperliquid-markets.js";
import { PAPER_PERP_CANCEL_REASON, PAPER_PERP_REASON, paperPerp, paperPerpCancel, perpCancelSchema, perpIntent, perpOrderSchema, type PaperPerpDeps, type PerpCancel, type PerpOrder } from "../src/local-perps.js";
import { localSender } from "../src/local-sends.js";
import { keystoreSigner, withPolicy } from "../src/managed-signer.js";
import { callTool } from "../src/mcp-server.js";
import { Secret } from "../src/redact.js";
import { startSignerQueue, type SignerQueue } from "../src/signer-queue.js";
import { CAPS } from "./fixtures.js";

const ETH_MARKET: HyperliquidMarket = { coin: "ETH", assetIndex: 1, market: "perp", maxLeverage: 25 };
const ETH_HYPER: HyperMarket = { ...ETH_MARKET, szDecimals: 4, midKey: "ETH" };
const EVM_KEY = `0x${"11".repeat(32)}` as Hex;
const evm = privateKeyToAccount(EVM_KEY);
const solana = Keypair.fromSeed(new Uint8Array(32).fill(3)).publicKey.toBase58();
const TOKEN = "t".repeat(40);

function makePaperDeps(overrides: Partial<PaperPerpDeps> = {}): PaperPerpDeps {
  return {
    enabledChainKeys: new Set(["hypercore"]),
    maxSlippageBps: 300,
    hyperMarket: async (coin) => (coin === "ETH" ? ETH_HYPER : null),
    markPrice: async (midKey) => (midKey === "ETH" ? 2000 : null),
    ...overrides,
  };
}

function makeOrder(overrides: Partial<PerpOrder> = {}): PerpOrder {
  return {
    kind: "perp",
    idempotencyKey: "perp-1",
    coin: "ETH",
    side: "buy",
    notionalUsd: 100,
    slippageBps: 50,
    mode: "paper",
    ...overrides,
  };
}

type Job = { id: string; kind: string; payload: { network: string; nonce: number; action: HyperliquidAction } };

async function lease(queue: SignerQueue): Promise<Job> {
  const response = await fetch(`${queue.url}/signer/v1/jobs?wait=5`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(response.status, 200);
  return (await response.json()) as Job;
}

async function answer(queue: SignerQueue, id: string, body: unknown): Promise<void> {
  const response = await fetch(`${queue.url}/signer/v1/jobs/${id}/result`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal(response.status, 204);
}

async function signJob(job: Job) {
  const { network, nonce, action } = job.payload;
  const raw = await evm.signTypedData(agentTypedData(action, nonce, network === "mainnet"));
  return { r: `0x${raw.slice(2, 66)}`, s: `0x${raw.slice(66, 130)}`, v: Number.parseInt(raw.slice(130, 132), 16) };
}

async function hyperliquidInfo(position: { coin: string; szi: string } | null = null): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { type } = JSON.parse(body) as { type: string };
      const assetPositions = position
        ? [{ position: { coin: position.coin, szi: position.szi, leverage: { type: "isolated", value: 1 } } }]
        : [];
      const reply =
        type === "meta"
          ? { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }, { name: "ETH", szDecimals: 4, maxLeverage: 25 }] }
          : type === "allMids"
            ? { BTC: "91000", ETH: "2000" }
            : type === "clearinghouseState"
              ? { assetPositions }
              : null;
      response.writeHead(reply ? 200 : 404, { "content-type": "application/json" });
      response.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

test("perpOrderSchema and perpCancelSchema validate GTC, SL/TP trigger fields, and cancel defaults", () => {
  const gtc = perpOrderSchema.parse({ idempotencyKey: "g1", coin: "ETH", side: "buy", notionalUsd: 50, slippageBps: 50, tif: "Gtc", limitPx: 1900, takeProfitPx: 2300, stopLossPx: 1800, triggerMarket: false });
  assert.equal(gtc.mode, "dry_run");
  assert.equal(gtc.tif, "Gtc");
  assert.equal(gtc.limitPx, 1900);
  assert.equal(gtc.takeProfitPx, 2300);
  assert.equal(gtc.stopLossPx, 1800);
  assert.equal(gtc.triggerMarket, false);

  const cancelDefault = perpCancelSchema.parse({ idempotencyKey: "c1", coin: "ETH", oid: 42 });
  assert.equal(cancelDefault.mode, "dry_run");
  assert.equal(perpCancelSchema.parse({ idempotencyKey: "c2", coin: "ETH", oid: 42, mode: "paper" }).mode, "paper");
  assert.equal(perpCancelSchema.parse({ idempotencyKey: "c3", coin: "ETH", oid: 42, mode: "live" }).mode, "live");
  assert.throws(() => perpCancelSchema.parse({ idempotencyKey: "c4", coin: "ETH", oid: 0 }));
  assert.throws(() => perpCancelSchema.parse({ idempotencyKey: "c5", coin: "ETH", oid: 42, extra: true }));
});

test("hyperOrder builds GTC limits, normalTpsl entry+triggers, and positionTpsl triggers", () => {
  const gtc = hyperOrder(perpIntent(makeOrder({ tif: "Gtc", limitPx: 1950 }), ETH_MARKET, 0), ETH_HYPER, 2000, { side: "flat" });
  assert.deepEqual(gtc, {
    type: "order",
    orders: [{ a: 1, b: true, p: "1950", s: "0.0512", r: false, t: { limit: { tif: "Gtc" } } }],
    grouping: "na",
  });

  assert.throws(() => hyperOrder(perpIntent(makeOrder({ tif: "Gtc" }), ETH_MARKET, 0), ETH_HYPER, 2000), /requires a positive limitPx/);
  assert.throws(() => hyperOrder(perpIntent(makeOrder({ limitPx: 1950 }), ETH_MARKET, 0), ETH_HYPER, 2000), /limitPx applies only to GTC/);

  const normal = hyperOrder(
    perpIntent(makeOrder({ tif: "Gtc", limitPx: 2000, takeProfitPx: 2400, stopLossPx: 1800, triggerMarket: true }), ETH_MARKET, 0),
    ETH_HYPER,
    2000,
    { side: "flat" },
  );
  assert.equal(normal.grouping, "normalTpsl");
  assert.equal(normal.orders.length, 3);
  assert.deepEqual(normal.orders[0], { a: 1, b: true, p: "2000", s: "0.05", r: false, t: { limit: { tif: "Gtc" } } });
  assert.deepEqual(normal.orders[1], { a: 1, b: false, p: "2388", s: "0.05", r: true, t: { trigger: { isMarket: true, triggerPx: "2400", tpsl: "tp" } } });
  assert.deepEqual(normal.orders[2], { a: 1, b: false, p: "1791", s: "0.05", r: true, t: { trigger: { isMarket: true, triggerPx: "1800", tpsl: "sl" } } });

  assert.throws(() => hyperOrder(perpIntent(makeOrder({ takeProfitPx: 1900 }), ETH_MARKET, 0), ETH_HYPER, 2000), /takeProfitPx must be above entry/);
  assert.throws(() => hyperOrder(perpIntent(makeOrder({ stopLossPx: 2100 }), ETH_MARKET, 0), ETH_HYPER, 2000), /stopLossPx must be below entry/);

  const longPos: PerpPosition = { side: "long", size: 0.03, margin: "isolated", leverage: 1 };
  const posTpsl = hyperOrder(
    perpIntent(makeOrder({ side: "sell", reduceOnly: true, takeProfitPx: 2500, stopLossPx: 1800, triggerMarket: false }), ETH_MARKET, 0),
    ETH_HYPER,
    2000,
    longPos,
  );
  assert.equal(posTpsl.grouping, "positionTpsl");
  assert.deepEqual(posTpsl.orders, [
    { a: 1, b: false, p: "2500", s: "0.03", r: true, t: { trigger: { isMarket: false, triggerPx: "2500", tpsl: "tp" } } },
    { a: 1, b: false, p: "1800", s: "0.03", r: true, t: { trigger: { isMarket: false, triggerPx: "1800", tpsl: "sl" } } },
  ]);

  assert.throws(
    () => hyperOrder(perpIntent(makeOrder({ side: "sell", reduceOnly: true, takeProfitPx: 2500 }), ETH_MARKET, 0), ETH_HYPER, 2000, { side: "flat" }),
    /no open ETH long position to reduce/,
  );
});

test("paper mode for perp GTC, triggers, and perp_cancel is stateless with no signer or broadcast", async () => {
  const gtcPaper = await paperPerp(makeOrder({ tif: "Gtc", limitPx: 1950, takeProfitPx: 2400, stopLossPx: 1800 }), makePaperDeps());
  assert.equal(gtcPaper.status, "paper_fill");
  if (gtcPaper.status === "paper_fill") {
    assert.equal(gtcPaper.fill.tif, "Gtc");
    assert.equal(gtcPaper.fill.fillPx, "1950");
    assert.equal(gtcPaper.fill.grouping, "normalTpsl");
    assert.equal(gtcPaper.fill.triggers?.length, 2);
    assert.equal(gtcPaper.reason, PAPER_PERP_REASON);
  }

  const cancel: PerpCancel = { kind: "perp_cancel", idempotencyKey: "pc-1", coin: "ETH", oid: 999, mode: "paper" };
  const canceled = await paperPerpCancel(cancel, makePaperDeps());
  assert.deepEqual(canceled, {
    kind: "perp_cancel",
    status: "paper_cancel",
    cancel: { coin: "ETH", assetIndex: 1, oid: 999 },
    reason: PAPER_PERP_CANCEL_REASON,
  });

  const unlisted = await paperPerpCancel({ ...cancel, coin: "NOPE" }, makePaperDeps());
  assert.equal(unlisted.status, "skipped");
  assert.match(unlisted.reason, /not a listed Hyperliquid perp/);
});

test("sendHypercore accepts resting GTC/trigger orders and cancel success responses", async () => {
  assert.deepEqual(readExchangeResponse({ status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } }), {
    status: "ok",
    statuses: [{ success: true }],
  });

  const config = loadConfig({ ...CAPS, MAX_USD_PER_TRADE: "50", DAILY_USD_CAP: "100", HYPERLIQUID_API_URL: "http://127.0.0.1:1" });
  const signer = withPolicy(keystoreSigner({ evm: null, solana: null, hyperliquid: new Secret(EVM_KEY), evmAddress: null, solanaAddress: null }), config);

  const gtcOrder = buildOrder({ asset: 1, isBuy: true, limitPx: 1950, size: 0.01, tif: "Gtc" });
  const gtcResult = await broadcastRoute(
    config,
    signer,
    { kind: "hypercore", description: "ETH gtc", chain: { kind: "hypercore", market: "perp" }, legs: [], hyperliquidActions: [gtcOrder] },
    1,
    (async () => new Response(JSON.stringify({ status: "ok", response: { type: "order", data: { statuses: [{ resting: { oid: 777 } }] } } }), { status: 200 })) as unknown as typeof fetch,
  );
  assert.equal(gtcResult.venue, "hypercore");
  if (gtcResult.venue === "hypercore") {
    assert.deepEqual(gtcResult.resting, [{ oid: 777 }]);
    assert.equal(gtcResult.txs[0]?.outcome, "landed");
    assert.match(gtcResult.txs[0]?.note ?? "", /resting oid 777/);
  }

  const cancelAction = buildCancel(1, 777);
  const cancelResult = await broadcastRoute(
    config,
    signer,
    { kind: "hypercore", description: "cancel ETH 777", chain: { kind: "hypercore", market: "perp" }, legs: [], hyperliquidActions: [cancelAction] },
    1,
    (async () => new Response(JSON.stringify({ status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } }), { status: 200 })) as unknown as typeof fetch,
  );
  assert.equal(cancelResult.venue, "hypercore");
  assert.equal(cancelResult.txs[0]?.outcome, "landed");
  assert.equal(cancelResult.txs[0]?.note, "canceled");

  resetExecutorState();
  const sent: SendRequest[] = [];
  const deps: ExecutorDeps = {
    config: { ...loadConfig({}), enabledChainKeys: new Set(["hypercore"]) },
    mode: "live",
    spentTodayUsd: 0,
    quoteHop: async () => {
      throw new Error("unused");
    },
    markPrice: async () => 2000,
    hyperMarket: async () => ETH_HYPER,
    perpPosition: async () => ({ side: "flat" }),
    send: async (request) => {
      sent.push(request);
      return { venue: "hypercore", txs: [{ chainKey: "hypercore", txHash: "hl:1", from: evm.address, to: "order", value: "0", outcome: "landed" }], fill: null, resting: [{ oid: 888 }] };
    },
    supportTierFor: () => "live",
    now: () => 1_000,
  };
  const report = await execute(perpIntent(makeOrder({ idempotencyKey: "exec-gtc", tif: "Gtc", limitPx: 1950, mode: "live" }), ETH_MARKET, 0), deps);
  assert.equal(report.decision, "sent");
  assert.equal(sent.length, 1);
  const placed = sent[0]!.hyperliquidActions.find((a): a is OrderAction => a.type === "order");
  assert.ok(placed && "limit" in placed.orders[0]!.t && placed.orders[0]!.t.limit.tif === "Gtc");
});

test("MCP perp_cancel and localSender handle dry_run, paper, and live with WHALE_BROADCAST off and zero spend", async () => {
  const noSigner = await callTool({ executorUrl: "http://127.0.0.1:1", executorAuthToken: null }, "perp_cancel", { idempotencyKey: "c-no", coin: "ETH", oid: 55 });
  assert.deepEqual(noSigner, { kind: "perp_cancel", status: "skipped", reason: "a perp cancel needs whale-signer. set WHALE_SIGNER_KEYSTORE and run whale-signer serve" });

  const info = await hyperliquidInfo({ coin: "ETH", szi: "0.05" });
  const queue = await startSignerQueue({ token: TOKEN, port: 0, answerTimeoutMs: 5_000 });
  try {
    const paperReply = await callTool(
      { executorUrl: "http://127.0.0.1:1", executorAuthToken: null, env: { HYPERLIQUID_API_URL: info.url } },
      "perp_cancel",
      { idempotencyKey: "c-paper", coin: "ETH", oid: 55, mode: "paper" },
    );
    assert.deepEqual(paperReply, {
      kind: "perp_cancel",
      status: "paper_cancel",
      cancel: { coin: "ETH", assetIndex: 1, oid: 55 },
      reason: PAPER_PERP_CANCEL_REASON,
    });

    const send = localSender(
      { HYPERLIQUID_API_URL: info.url, MAX_USD_PER_TRADE: "100", DAILY_USD_CAP: "100" },
      queue,
      { evmAddress: evm.address, solanaAddress: solana, token: TOKEN, port: 0, answerTimeoutMs: 5_000, bitcoinPublicKey: null },
    );

    const dryCancel = await send({ kind: "perp_cancel", idempotencyKey: "c-dry", coin: "ETH", oid: 55, mode: "dry_run" });
    assert.equal(dryCancel.status, "would_send");
    assert.match(dryCancel.reason, /hypercore cancel ETH asset 1 oid 55 actions cancel/);

    const liveCancelPromise = send({ kind: "perp_cancel", idempotencyKey: "c-live", coin: "ETH", oid: 55, mode: "live" });
    const cancelJob = await lease(queue);
    assert.deepEqual(cancelJob.payload.action, { type: "cancel", cancels: [{ a: 1, o: 55 }] });
    await answer(queue, cancelJob.id, { decision: "signed", result: { signature: await signJob(cancelJob) } });
    const liveCancel = await liveCancelPromise;
    assert.equal(liveCancel.status, "signed");
    assert.equal(liveCancel.broadcast, false);
    assert.deepEqual(liveCancel.txs.map((tx) => [tx.to, tx.outcome]), [["cancel", "signed"]]);

    const dryTpsl = await send({
      kind: "perp",
      idempotencyKey: "tpsl-dry",
      coin: "ETH",
      side: "sell",
      notionalUsd: 50,
      slippageBps: 50,
      reduceOnly: true,
      takeProfitPx: 2400,
      stopLossPx: 1800,
      mode: "dry_run",
    });
    assert.equal(dryTpsl.status, "would_send");
    assert.match(dryTpsl.reason, /grouping positionTpsl tp 2400 sl 1800/);

    const liveTpslPromise = send({
      kind: "perp",
      idempotencyKey: "tpsl-live",
      coin: "ETH",
      side: "sell",
      notionalUsd: 50,
      slippageBps: 50,
      reduceOnly: true,
      takeProfitPx: 2400,
      stopLossPx: 1800,
      mode: "live",
    });
    const tpslJob = await lease(queue);
    assert.equal(tpslJob.payload.action.type, "order");
    if (tpslJob.payload.action.type === "order") {
      assert.equal(tpslJob.payload.action.grouping, "positionTpsl");
      assert.equal(tpslJob.payload.action.orders.length, 2);
    }
    await answer(queue, tpslJob.id, { decision: "signed", result: { signature: await signJob(tpslJob) } });
    const liveTpsl = await liveTpslPromise;
    assert.equal(liveTpsl.status, "signed");
    assert.equal(liveTpsl.broadcast, false);
  } finally {
    await queue.close();
    await info.close();
  }
});

test("buildTriggerOrder keeps Hyperliquid msgpack field order isMarket, triggerPx, tpsl", () => {
  const wire = buildTriggerOrder({ asset: 1, isBuy: false, limitPx: 1750, triggerPx: 1800, size: 0.05, tpsl: "sl", isMarket: true });
  assert.ok("trigger" in wire.t);
  assert.deepEqual(Object.keys(wire.t.trigger), ["isMarket", "triggerPx", "tpsl"]);
});

test("GTC sell below mark sizes from mark, wired trigger bounds reject rounding onto entry, and partial batch rejection fails loud", async () => {
  const marketableSell = hyperOrder(
    perpIntent(makeOrder({ side: "sell", notionalUsd: 100, tif: "Gtc", limitPx: 500 }), ETH_MARKET, 0),
    ETH_HYPER,
    2000,
    { side: "flat" },
  );
  assert.equal(marketableSell.orders[0]?.s, "0.05");

  assert.throws(
    () => hyperOrder(perpIntent(makeOrder({ tif: "Gtc", limitPx: 2000, stopLossPx: 1999.94 }), ETH_MARKET, 0), ETH_HYPER, 2000),
    /stopLossPx must be below entry price for a buy/,
  );

  const config = loadConfig({ ...CAPS, MAX_USD_PER_TRADE: "100", DAILY_USD_CAP: "200", HYPERLIQUID_API_URL: "http://127.0.0.1:1" });
  const signer = withPolicy(keystoreSigner({ evm: null, solana: null, hyperliquid: new Secret(EVM_KEY), evmAddress: null, solanaAddress: null }), config);
  const normal = hyperOrder(
    perpIntent(makeOrder({ notionalUsd: 50, takeProfitPx: 2400, stopLossPx: 1800 }), ETH_MARKET, 0),
    ETH_HYPER,
    2000,
    { side: "flat" },
  );

  await assert.rejects(
    broadcastRoute(
      config,
      signer,
      { kind: "hypercore", description: "ETH normalTpsl", chain: { kind: "hypercore", market: "perp" }, legs: [], hyperliquidActions: [normal] },
      1,
      (async () => new Response(JSON.stringify({ status: "ok", response: { type: "order", data: { statuses: [{ resting: { oid: 1 } }, { resting: { oid: 2 } }, { resting: { oid: 3 } }] } } }), { status: 200 })) as unknown as typeof fetch,
    ),
    /hyperliquid ioc order is resting/,
  );

  await assert.rejects(
    broadcastRoute(
      config,
      signer,
      { kind: "hypercore", description: "ETH normalTpsl partial", chain: { kind: "hypercore", market: "perp" }, legs: [], hyperliquidActions: [normal] },
      1,
      (async () => new Response(JSON.stringify({ status: "ok", response: { type: "order", data: { statuses: [{ filled: { totalSz: "0.025", avgPx: "2000" } }, { error: "Invalid TP/SL price" }, { resting: { oid: 3 } }] } } }), { status: 200 })) as unknown as typeof fetch,
    ),
    /hyperliquid partially rejected the order batch: Invalid TP\/SL price/,
  );
});

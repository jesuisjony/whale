import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loadConfig } from "../src/config.js";
import type { HyperliquidMarket } from "../src/domain.js";
import { execute, resetExecutorState, type ExecutorDeps, type SendRequest } from "../src/executor.js";
import { agentTypedData, type HyperliquidAction, type PerpPosition } from "../src/hyperliquid.js";
import { resetHyperMeta, type HyperMarket } from "../src/hyperliquid-markets.js";
import { PAPER_PERP_REASON, paperPerp, perpIntent, perpOrderSchema, type PaperPerpDeps, type PerpOrder } from "../src/local-perps.js";
import { localSender } from "../src/local-sends.js";
import { callTool } from "../src/mcp-server.js";
import { startSignerQueue } from "../src/signer-queue.js";

const ETH_MARKET: HyperliquidMarket = { coin: "ETH", assetIndex: 1, market: "perp", maxLeverage: 25 };
const ETH_HYPER: HyperMarket = { ...ETH_MARKET, szDecimals: 4, midKey: "ETH" };
const BTC_HYPER: HyperMarket = { coin: "BTC", assetIndex: 0, market: "perp", maxLeverage: 40, szDecimals: 5, midKey: "BTC" };

function makePaperDeps(overrides: Partial<PaperPerpDeps> = {}): PaperPerpDeps {
  return {
    enabledChainKeys: new Set(["hypercore"]),
    maxSlippageBps: 300,
    hyperMarket: async (coin) => (coin === "ETH" ? ETH_HYPER : coin === "BTC" ? BTC_HYPER : null),
    markPrice: async (midKey) => (midKey === "ETH" ? 2000 : midKey === "BTC" ? 91000 : null),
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

function makeExecutorDeps(
  mode: "dry_run" | "live",
  position: PerpPosition | null,
  sent: SendRequest[],
  env: Record<string, string> = {},
  mark = 2000,
): ExecutorDeps {
  return {
    config: { ...loadConfig(env), enabledChainKeys: new Set(["hypercore"]) },
    mode,
    liquidityOf: async () => null,
    spentTodayUsd: 0,
    quoteHop: async () => {
      throw new Error("perp does not quote DEX hops");
    },
    markPrice: async () => mark,
    hyperMarket: async () => ETH_HYPER,
    perpPosition: position === null ? undefined : async () => position,
    send: async (request) => {
      sent.push(request);
      return { venue: "hypercore", txs: [], fill: { totalSz: "0.01", avgPx: String(mark) } };
    },
    readBalance: async () => 100,
    priceOf: () => 1,
    supportTierFor: () => "live",
    now: () => 1_000,
  };
}

test("perpOrderSchema defaults mode to dry_run and accepts paper, live, and optional reduceOnly", () => {
  const base = { idempotencyKey: "k1", coin: "ETH", side: "buy", notionalUsd: 20, slippageBps: 50 };
  const parsedDefault = perpOrderSchema.parse(base);
  assert.equal(parsedDefault.mode, "dry_run");
  assert.equal(parsedDefault.reduceOnly, undefined);
  assert.equal(perpOrderSchema.parse({ ...base, mode: "paper" }).mode, "paper");
  assert.equal(perpOrderSchema.parse({ ...base, mode: "live", reduceOnly: true }).reduceOnly, true);
});

test("paper perp simulates fills at mark price adjusted by slippageBps for buy and sell", async () => {
  const buy = await paperPerp(makeOrder({ side: "buy", notionalUsd: 100, slippageBps: 50 }), makePaperDeps());
  assert.deepEqual(buy, {
    kind: "perp",
    status: "paper_fill",
    fill: {
      coin: "ETH",
      assetIndex: 1,
      side: "buy",
      reduceOnly: false,
      size: "0.05",
      markPx: 2000,
      fillPx: "2010",
      notionalUsd: 100.5,
      slippageBps: 50,
    },
    reason: PAPER_PERP_REASON,
  });

  const sell = await paperPerp(makeOrder({ side: "sell", notionalUsd: 100, slippageBps: 50 }), makePaperDeps());
  assert.deepEqual(sell, {
    kind: "perp",
    status: "paper_fill",
    fill: {
      coin: "ETH",
      assetIndex: 1,
      side: "sell",
      reduceOnly: false,
      size: "0.05",
      markPx: 2000,
      fillPx: "1990",
      notionalUsd: 99.5,
      slippageBps: 50,
    },
    reason: PAPER_PERP_REASON,
  });
});

test("paper perp enforces lot rounding, 10 USD venue minimum, chain enablement, and slippage limit", async () => {
  const underMin = await paperPerp(makeOrder({ notionalUsd: 9.99 }), makePaperDeps());
  assert.deepEqual(underMin, { kind: "perp", status: "skipped", reason: "hyperliquid perp orders need at least 10 USD notional" });

  const roundedUnderMin = await paperPerp(makeOrder({ coin: "BTC", notionalUsd: 10, slippageBps: 50 }), makePaperDeps());
  assert.deepEqual(roundedUnderMin, { kind: "perp", status: "skipped", reason: "hyperliquid perp order rounds to 9.1 USD, under the 10 USD minimum" });

  const disabled = await paperPerp(makeOrder(), makePaperDeps({ enabledChainKeys: new Set(["base"]) }));
  assert.deepEqual(disabled, { kind: "perp", status: "skipped", reason: "chain hypercore is disabled" });

  const overSlip = await paperPerp(makeOrder({ slippageBps: 500 }), makePaperDeps({ maxSlippageBps: 300 }));
  assert.deepEqual(overSlip, { kind: "perp", status: "skipped", reason: "slippage exceeds 300 bps" });

  const unknown = await paperPerp(makeOrder({ coin: "DOGE" }), makePaperDeps());
  assert.deepEqual(unknown, { kind: "perp", status: "skipped", reason: "DOGE is not a listed Hyperliquid perp" });
});

test("paper perp is pure, stateless, and writes nothing to disk", async () => {
  const home = mkdtempSync(join(tmpdir(), "whale-perp-paper-"));
  const saved = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
  process.env.HOME = home;
  process.env.XDG_DATA_HOME = join(home, "data");
  try {
    const first = await paperPerp(makeOrder({ idempotencyKey: "a" }), makePaperDeps());
    const repeat = await paperPerp(makeOrder({ idempotencyKey: "a" }), makePaperDeps());
    const other = await paperPerp(makeOrder({ idempotencyKey: "b" }), makePaperDeps());
    assert.deepEqual(first, repeat);
    assert.deepEqual(first, other);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.deepEqual(readdirSync(home), []);
});

test("paper perp with reduceOnly caps to open opposing position and skips when flat or unreadable", async () => {
  const capped = await paperPerp(
    makeOrder({ side: "sell", notionalUsd: 100, reduceOnly: true }),
    makePaperDeps({ perpPosition: async () => ({ side: "long", size: 0.02, margin: "cross", leverage: 10 }) }),
  );
  assert.equal(capped.status, "paper_fill");
  if (capped.status === "paper_fill") {
    assert.equal(capped.fill.reduceOnly, true);
    assert.equal(capped.fill.size, "0.02");
    assert.equal(capped.fill.fillPx, "1990");
    assert.equal(capped.fill.notionalUsd, 39.8);
  }

  const flat = await paperPerp(
    makeOrder({ side: "sell", notionalUsd: 100, reduceOnly: true }),
    makePaperDeps({ perpPosition: async () => ({ side: "flat" }) }),
  );
  assert.deepEqual(flat, { kind: "perp", status: "skipped", reason: "no open ETH long position to reduce" });

  const unreadable = await paperPerp(makeOrder({ side: "sell", notionalUsd: 100, reduceOnly: true }), makePaperDeps());
  assert.deepEqual(unreadable, { kind: "perp", status: "skipped", reason: "hyperliquid position unreadable" });
});

test("MCP perp paper mode works without whale-signer, ignores caps, and never calls signer even with WHALE_BROADCAST on", async () => {
  resetHyperMeta();
  const signed: unknown[] = [];
  const fakeFetch: typeof fetch = (async (_url, init) => {
    const { type } = JSON.parse(String(init?.body)) as { type: string };
    const body = type === "meta" ? { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }, { name: "ETH", szDecimals: 4, maxLeverage: 25 }] } : type === "allMids" ? { BTC: "91000", ETH: "2000" } : null;
    return new Response(JSON.stringify(body), { status: body ? 200 : 404, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const result = await callTool(
    {
      executorUrl: "http://127.0.0.1:1",
      executorAuthToken: null,
      fetchImpl: fakeFetch,
      env: {
        WHALE_BROADCAST: "true",
        MAX_USD_PER_TRADE: "5",
        DAILY_USD_CAP: "5",
        HYPERCORE_SELL_LIMITS: JSON.stringify({ "hypercore:perp:1:sold": "1" }),
      },
      localSend: async (command) => {
        signed.push(command);
        throw new Error("paper perp reached the signer");
      },
    },
    "perp",
    { idempotencyKey: "mcp-paper-1", coin: "ETH", side: "sell", notionalUsd: 50, slippageBps: 50, mode: "paper" },
  );
  assert.deepEqual(result, {
    kind: "perp",
    status: "paper_fill",
    fill: {
      coin: "ETH",
      assetIndex: 1,
      side: "sell",
      reduceOnly: false,
      size: "0.025",
      markPx: 2000,
      fillPx: "1990",
      notionalUsd: 49.75,
      slippageBps: 50,
    },
    reason: PAPER_PERP_REASON,
  });
  assert.deepEqual(signed, []);

  const withoutSigner = await callTool(
    { executorUrl: "http://127.0.0.1:1", executorAuthToken: null, fetchImpl: fakeFetch, env: {} },
    "perp",
    { idempotencyKey: "mcp-paper-2", coin: "ETH", side: "buy", notionalUsd: 20, slippageBps: 50, mode: "paper" },
  );
  assert.equal((withoutSigner as { status: string }).status, "paper_fill");

  const defaultWithoutSigner = await callTool(
    { executorUrl: "http://127.0.0.1:1", executorAuthToken: null, fetchImpl: fakeFetch, env: {} },
    "perp",
    { idempotencyKey: "mcp-dry-no-signer", coin: "ETH", side: "buy", notionalUsd: 20, slippageBps: 50 },
  );
  assert.equal((defaultWithoutSigner as { status: string }).status, "skipped");
  assert.match((defaultWithoutSigner as { reason: string }).reason, /needs whale-signer/);
});

test("executor reduceOnly caps size to open opposing position, passes r: true, and refuses flat or same-side", async () => {
  resetExecutorState();
  const sent: SendRequest[] = [];
  const sellIntent = perpIntent(makeOrder({ idempotencyKey: "ro-sell-cap", side: "sell", notionalUsd: 100, reduceOnly: true, mode: "live" }), ETH_MARKET, 0);
  const sellReport = await execute(sellIntent, makeExecutorDeps("live", { side: "long", size: 0.02, margin: "cross", leverage: 10 }, sent));
  assert.equal(sellReport.decision, "sent", sellReport.reason);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.hyperliquidActions.length, 1);
  const sellAction = sent[0]!.hyperliquidActions[0]!;
  assert.equal(sellAction.type, "order");
  assert.equal(sellAction.orders[0]!.r, true);
  assert.equal(sellAction.orders[0]!.b, false);
  assert.equal(sellAction.orders[0]!.s, "0.02");

  const buyIntent = perpIntent(makeOrder({ idempotencyKey: "ro-buy-cap", side: "buy", notionalUsd: 100, reduceOnly: true, mode: "live" }), ETH_MARKET, 0);
  const buyReport = await execute(buyIntent, makeExecutorDeps("live", { side: "short", size: 0.015, margin: "isolated", leverage: 3 }, sent));
  assert.equal(buyReport.decision, "sent", buyReport.reason);
  const buyAction = sent[1]!.hyperliquidActions[0]!;
  assert.equal(buyAction.type, "order");
  assert.equal(buyAction.orders[0]!.r, true);
  assert.equal(buyAction.orders[0]!.b, true);
  assert.equal(buyAction.orders[0]!.s, "0.015");

  const partialIntent = perpIntent(makeOrder({ idempotencyKey: "ro-partial", side: "sell", notionalUsd: 20, reduceOnly: true, mode: "live" }), ETH_MARKET, 0);
  const partialReport = await execute(partialIntent, makeExecutorDeps("live", { side: "long", size: 0.5, margin: "cross", leverage: 10 }, sent));
  assert.equal(partialReport.decision, "sent", partialReport.reason);
  const partialAction = sent[2]!.hyperliquidActions[0]!;
  assert.equal(partialAction.type, "order");
  assert.equal(partialAction.orders[0]!.s, "0.01");
  assert.equal(partialAction.orders[0]!.r, true);

  const subTenClose = perpIntent(makeOrder({ idempotencyKey: "ro-sub-ten", side: "sell", notionalUsd: 20, reduceOnly: true, mode: "live" }), ETH_MARKET, 0);
  const subTenReport = await execute(subTenClose, makeExecutorDeps("live", { side: "long", size: 0.003, margin: "cross", leverage: 10 }, sent));
  assert.equal(subTenReport.decision, "sent", subTenReport.reason);
  const subTenAction = sent[3]!.hyperliquidActions[0]!;
  assert.equal(subTenAction.type, "order");
  assert.equal(subTenAction.orders[0]!.s, "0.003");
  assert.equal(subTenAction.orders[0]!.r, true);

  const flatReport = await execute(
    perpIntent(makeOrder({ idempotencyKey: "ro-flat", side: "sell", notionalUsd: 20, reduceOnly: true, mode: "live" }), ETH_MARKET, 0),
    makeExecutorDeps("live", { side: "flat" }, sent),
  );
  assert.deepEqual([flatReport.decision, flatReport.reason], ["skipped", "no open ETH long position to reduce"]);

  const sameSideSell = await execute(
    perpIntent(makeOrder({ idempotencyKey: "ro-same-sell", side: "sell", notionalUsd: 20, reduceOnly: true, mode: "live" }), ETH_MARKET, 0),
    makeExecutorDeps("live", { side: "short", size: 0.1, margin: "cross", leverage: 10 }, sent),
  );
  assert.deepEqual([sameSideSell.decision, sameSideSell.reason], ["skipped", "no open ETH long position to reduce"]);

  const sameSideBuy = await execute(
    perpIntent(makeOrder({ idempotencyKey: "ro-same-buy", side: "buy", notionalUsd: 20, reduceOnly: true, mode: "live" }), ETH_MARKET, 0),
    makeExecutorDeps("live", { side: "long", size: 0.1, margin: "cross", leverage: 10 }, sent),
  );
  assert.deepEqual([sameSideBuy.decision, sameSideBuy.reason], ["skipped", "no open ETH short position to reduce"]);

  const unreadable = await execute(
    perpIntent(makeOrder({ idempotencyKey: "ro-unreadable", side: "sell", notionalUsd: 20, reduceOnly: true, mode: "live" }), ETH_MARKET, 0),
    makeExecutorDeps("live", null, sent),
  );
  assert.deepEqual([unreadable.decision, unreadable.reason], ["skipped", "hyperliquid position unreadable"]);

  const dryReport = await execute(
    perpIntent(makeOrder({ idempotencyKey: "ro-dry", side: "sell", notionalUsd: 100, reduceOnly: true, mode: "dry_run" }), ETH_MARKET, 0),
    makeExecutorDeps("dry_run", { side: "long", size: 0.02, margin: "cross", leverage: 10 }, sent),
  );
  assert.equal(dryReport.decision, "would_send");
  assert.match(dryReport.reason, /reduceOnly size 0\.02 actions order$/);
});

test("localSender passes r: true to whale-signer for reduceOnly and keeps signer spend accounting unchanged", async () => {
  resetHyperMeta();
  const positions = [{ position: { coin: "ETH", szi: "0.01", leverage: { type: "cross", value: 10 } } }];
  const info = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { type } = JSON.parse(body) as { type: string };
      const reply = type === "meta" ? { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }, { name: "ETH", szDecimals: 4, maxLeverage: 25 }] } : type === "allMids" ? { BTC: "91000", ETH: "2000" } : type === "clearinghouseState" ? { assetPositions: positions } : null;
      res.writeHead(reply ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => info.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(info.address() as AddressInfo).port}`;
  const token = "t".repeat(40);
  const key = `0x${"11".repeat(32)}` as Hex;
  const account = privateKeyToAccount(key);
  const setup = { evmAddress: account.address, solanaAddress: Keypair.fromSeed(new Uint8Array(32).fill(3)).publicKey.toBase58(), token, port: 0, answerTimeoutMs: 5_000, bitcoinPublicKey: null };
  const queue = await startSignerQueue({ token, port: 0, answerTimeoutMs: 5_000 });
  try {
    const sendOverLimit = localSender({ HYPERLIQUID_API_URL: url, HYPERCORE_SELL_LIMITS: JSON.stringify({ "hypercore:perp:1:sold": "1" }) }, queue, setup);
    const refused = await sendOverLimit({ kind: "perp", idempotencyKey: "ro-sell-limit", coin: "ETH", side: "sell", notionalUsd: 50, slippageBps: 50, reduceOnly: true, mode: "live" });
    assert.equal(refused.status, "skipped");
    assert.match(refused.reason, /^hypercore: 1000000 of hypercore:perp:1:sold is above its 1 limit$/);

    const send = localSender({ HYPERLIQUID_API_URL: url }, queue, setup);
    const pending = send({ kind: "perp", idempotencyKey: "ro-live-sign", coin: "ETH", side: "sell", notionalUsd: 50, slippageBps: 50, reduceOnly: true, mode: "live" });
    const leased = await fetch(`${queue.url}/signer/v1/jobs?wait=5`, { headers: { authorization: `Bearer ${token}` } });
    const job = (await leased.json()) as { id: string; payload: { network: string; nonce: number; action: HyperliquidAction } };
    assert.equal(job.payload.action.type, "order");
    assert.equal(job.payload.action.orders[0]!.r, true);
    assert.equal(job.payload.action.orders[0]!.s, "0.01");
    const raw = await account.signTypedData(agentTypedData(job.payload.action, job.payload.nonce, job.payload.network === "mainnet"));
    const signature = { r: `0x${raw.slice(2, 66)}`, s: `0x${raw.slice(66, 130)}`, v: Number.parseInt(raw.slice(130, 132), 16) };
    await fetch(`${queue.url}/signer/v1/jobs/${job.id}/result`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ decision: "signed", result: { signature } }) });
    const done = await pending;
    assert.equal(done.status, "signed");
    assert.equal(done.broadcast, false);
  } finally {
    await queue.close();
    await new Promise<void>((resolve) => info.close(() => resolve()));
  }
});

import { swapIntent as commandIntent } from "../src/commands.js";
import { swapTerms } from "../src/signing-policy/swap-terms.js";
import { kyberData, landedSend } from "./fixtures.js";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { decodeFunctionData, erc20Abi, type Hex } from "viem";
import pg from "pg";
import { privateKeyToAccount } from "viem/accounts";
import { resetSendClients } from "../src/broadcast.js";
import { loadConfig } from "../src/config.js";
import type { SwapIntent } from "../src/domain.js";
import { execute, resetExecutorState, type ExecutorDeps } from "../src/executor.js";
import { createExecutor } from "../src/executor-server.js";
import { commandErrorText } from "../src/command-callers.js";
import { DelayedTransfer } from "../src/spot-outcome.js";
import { localSender } from "../src/local-sends.js";
import { runCaps } from "../src/caps-command.js";
import { liveSendFromCli, parseCommand } from "../src/cli.js";
import { openLocalSignerSession } from "../src/local-signer-session.js";
import { callTool } from "../src/mcp-server.js";
import { closeSpendPools, reconcileReserved } from "../src/spend.js";
import { startSignerQueue, type SignerQueue } from "../src/signer-queue.js";
import { resetTokenDecimals, resolveTokenDecimals } from "../src/token-decimals.js";

const TOKEN = "t".repeat(40);
const evm = privateKeyToAccount(`0x${"11".repeat(32)}` as Hex);
const solana = Keypair.fromSeed(new Uint8Array(32).fill(3));
const DEST = "0x2222222222222222222222222222222222222222";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TKN = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ETH = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const DECIMALS_SELECTOR = "0x313ce567";

type Job = { id: string; payload: Record<string, unknown> };
type Chain = { url: string; sent: string[]; close: () => Promise<void> };

const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;

function rpcResult(method: string, params: unknown[], sent: string[]): unknown {
  switch (method) {
    case "eth_chainId":
      return "0x2105";
    case "eth_getBlockByNumber":
      return { number: "0x10", baseFeePerGas: "0x1000", hash: `0x${"ab".repeat(32)}`, timestamp: "0x1", transactions: [] };
    case "eth_blockNumber":
      return "0x10";
    case "eth_maxPriorityFeePerGas":
      return "0x1";
    case "eth_gasPrice":
      return "0x1000";
    case "eth_estimateGas":
      return "0xc350";
    case "eth_getBalance":
      return "0xde0b6b3a7640000";
    case "eth_call": {
      const call = (params[0] ?? {}) as { data?: string; input?: string };
      return (call.data ?? call.input ?? "").startsWith(DECIMALS_SELECTOR) ? word(6n) : word(1n);
    }
    case "eth_simulateV1":
      return [{ number: "0x11", hash: `0x${"ab".repeat(32)}`, timestamp: "0x2", gasLimit: "0x1c9c380", gasUsed: "0xc350", baseFeePerGas: "0x1", calls: [{ status: "0x1", returnData: "0x", gasUsed: "0xc350", logs: [] }] }];
    case "eth_getTransactionCount":
      return "0x7";
    case "eth_sendRawTransaction":
      sent.push(String(params[0]));
      return `0x${"cd".repeat(32)}`;
    case "eth_getTransactionReceipt":
      return { status: "0x1", gasUsed: "0x5208", effectiveGasPrice: "0x1", blockNumber: "0x10", transactionHash: `0x${"cd".repeat(32)}`, logs: [], type: "0x2", cumulativeGasUsed: "0x5208", from: evm.address, to: DEST, contractAddress: null, logsBloom: `0x${"0".repeat(512)}`, blockHash: `0x${"ab".repeat(32)}`, transactionIndex: "0x0" };
    default:
      return null;
  }
}

async function fakeChain(sendFails = false): Promise<Chain> {
  const sent: string[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk as Buffer));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://x");
      response.setHeader("content-type", "application/json");
      if (url.pathname.startsWith("/simple/price")) return response.end(JSON.stringify({ ethereum: { usd: 3000 } }));
      if (url.pathname.startsWith("/simple/token_price")) return response.end(JSON.stringify({ [USDC]: { usd: 1 }, [USDC.toLowerCase()]: { usd: 1 } }));
      if (url.pathname.startsWith("/token-pairs")) return response.end("[]");
      const text = Buffer.concat(chunks).toString("utf8");
      if (sendFails && text.includes("eth_sendRawTransaction")) {
        response.statusCode = 502;
        return response.end("{}");
      }
      const body = JSON.parse(text || "null") as unknown;
      const one = (call: { id: number; method: string; params?: unknown[] }) => ({ jsonrpc: "2.0", id: call.id, result: rpcResult(call.method, call.params ?? [], sent) });
      response.end(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body as { id: number; method: string })));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, sent, close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

function signEveryJob(queue: Pick<SignerQueue, "url">, seen: Job[]): () => void {
  let stopped = false;
  void (async () => {
    while (!stopped) {
      const response = await fetch(`${queue.url}/signer/v1/jobs?wait=1`, { headers: { authorization: `Bearer ${TOKEN}` } }).catch(() => null);
      if (!response || response.status !== 200) continue;
      const job = (await response.json()) as Job;
      seen.push(job);
      const tx = job.payload.tx as Record<string, string>;
      const signed = await evm.signTransaction({ type: "eip1559", chainId: job.payload.chainId as number, nonce: Number(tx.nonce), to: tx.to as Hex, value: BigInt(tx.value as string), data: tx.data as Hex, gas: BigInt(tx.gas as string), maxFeePerGas: BigInt(tx.maxFeePerGas as string), maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas as string) });
      await fetch(`${queue.url}/signer/v1/jobs/${job.id}/result`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ decision: "signed", result: { signedTransaction: signed } }) }).catch(() => null);
    }
  })();
  return () => {
    stopped = true;
  };
}

async function withLocalSender(env: Record<string, string>, run: (send: ReturnType<typeof localSender>, chain: Chain, jobs: Job[]) => Promise<void>, sendFails = false): Promise<void> {
  resetSendClients();
  resetTokenDecimals();
  const chain = await fakeChain(sendFails);
  const queue = await startSignerQueue({ token: TOKEN, port: 0, answerTimeoutMs: 5_000 });
  const jobs: Job[] = [];
  const stop = signEveryJob(queue, jobs);
  try {
    const send = localSender({ OWNER_WITHDRAW_ADDRESSES: DEST, RPC_URL_8453: chain.url, COINGECKO_API_BASE: chain.url, DEXSCREENER_API_BASE: chain.url, ...env }, queue, { evmAddress: evm.address, solanaAddress: solana.publicKey.toBase58(), token: TOKEN, port: 0, answerTimeoutMs: 5_000, bitcoinPublicKey: null });
    await run(send, chain, jobs);
  } finally {
    stop();
    await queue.close();
    await chain.close();
  }
}

const onBase = (address: string, symbol: string, decimals: number | null) => ({ chain: { kind: "evm" as const, chainId: 8453 }, chainKey: "base", address, symbol, decimals });

test("a token transfer is priced with the chain's decimals, so a caller's decimals cannot shrink 1,000,000 USDC under a 5 USD cap", () =>
  withLocalSender({ MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "25", TOKEN_RECOVERY_ALLOWLIST: USDC }, async (send, chain, jobs) => {
    const lied = await send({ kind: "transfer", idempotencyKey: "lie", mode: "live", asset: onBase(USDC, "USDC", 30), to: DEST, amount: "1000000000000" });
    assert.equal(lied.status, "skipped", JSON.stringify(lied));
    assert.match(lied.reason, /USDC decimals 30 do not match the chain's 6/);
    const unstated = await send({ kind: "transfer", idempotencyKey: "unstated", mode: "live", asset: onBase(USDC, "USDC", null), to: DEST, amount: "1000000000000" });
    assert.match(unstated.reason, /notional exceeds 5 USD/);
    const small = await send({ kind: "transfer", idempotencyKey: "small", mode: "live", asset: onBase(USDC, "USDC", 6), to: DEST, amount: "4000000" });
    assert.equal(small.status, "signed", JSON.stringify(small));
    assert.equal(jobs.length, 1);
    const data = (jobs[0]?.payload.tx as { data: Hex }).data;
    assert.equal(decodeFunctionData({ abi: erc20Abi, data }).args?.[1], 4_000_000n);
    assert.deepEqual(chain.sent, []);
  }));

test("concurrent live transfers reserve the daily cap before signing, so four 4.50 USD transfers cannot pass a 10 USD cap", () =>
  withLocalSender({ WHALE_BROADCAST: "true", MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "10" }, async (send, chain) => {
    const one = (key: string) => send({ kind: "transfer", idempotencyKey: key, mode: "live", asset: onBase(ETH, "ETH", 18), to: DEST, amount: "1500000000000000" });
    const results = await Promise.all(["c1", "c2", "c3", "c4"].map(one));
    assert.equal(results.filter((item) => item.status === "sent").length, 2, JSON.stringify(results.map((item) => [item.status, item.reason])));
    assert.equal(results.filter((item) => item.reason === "daily cap 10 USD").length, 2);
    assert.equal(chain.sent.length, 2);
    assert.equal((await one("c5")).reason, "daily cap 10 USD");
  }));

test("an explicit native backstop refuses a USD-allowed transfer before signing and allows equality", () =>
  withLocalSender({ MAX_USD_PER_TRADE: "5", MAX_NATIVE_VALUE_WEI: "1000000000000000" }, async (send, chain, jobs) => {
    const transfer = (amount: string) => send({ kind: "transfer", idempotencyKey: amount, mode: "live", asset: onBase(ETH, "ETH", 18), to: DEST, amount });
    const blocked = await transfer("1000000000000001");
    assert.deepEqual([blocked.status, blocked.reason, jobs.length], ["skipped", "native value exceeds the signing policy", 0]);
    assert.equal((await transfer("1000000000000000")).status, "signed");
    assert.equal(jobs.length, 1);
    assert.deepEqual(chain.sent, []);
  }));

test("a live transfer with no caps set is signed uncapped and, with WHALE_BROADCAST off, not sent", () =>
  withLocalSender({}, async (send, chain, jobs) => {
    const result = await send({ kind: "transfer", idempotencyKey: "no-caps", mode: "live", asset: onBase(ETH, "ETH", 18), to: DEST, amount: "1000000000000000" });
    assert.deepEqual([result.status, result.broadcast], ["signed", false]);
    assert.deepEqual(result.outcome, { chainKey: "base", tx: result.txs[0]?.txHash, state: "held" });
    assert.deepEqual([jobs.length, chain.sent.length], [1, 0]);
  }));

test("a live transfer with MAX_USD_PER_TRADE but no DAILY_USD_CAP has no daily limit", () =>
  withLocalSender({ MAX_USD_PER_TRADE: "5" }, async (send, chain, jobs) => {
    for (const key of ["d1", "d2", "d3"]) {
      const result = await send({ kind: "transfer", idempotencyKey: key, mode: "live", asset: onBase(ETH, "ETH", 18), to: DEST, amount: "1000000000000000" });
      assert.equal(result.status, "signed", key);
    }
    assert.deepEqual([jobs.length, chain.sent.length], [3, 0]);
  }));

test("a refused or held transfer gives its reservation back", () =>
  withLocalSender({ MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "5" }, async (send) => {
    const first = await send({ kind: "transfer", idempotencyKey: "h1", mode: "live", asset: onBase(ETH, "ETH", 18), to: DEST, amount: "1500000000000000" });
    const second = await send({ kind: "transfer", idempotencyKey: "h2", mode: "live", asset: onBase(ETH, "ETH", 18), to: DEST, amount: "1500000000000000" });
    assert.equal(first.status, "signed");
    assert.equal(second.status, "signed", "a held transfer spent nothing, so it does not use up the cap");
  }));

test("a transfer whose broadcast may have gone out keeps its reservation", () =>
  withLocalSender({ WHALE_BROADCAST: "true", MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "5" }, async (send) => {
    const one = (key: string) => send({ kind: "transfer", idempotencyKey: key, mode: "live", asset: onBase(ETH, "ETH", 18), to: DEST, amount: "1500000000000000" });
    await assert.rejects(one("lost"), (error: unknown) => {
      assert.ok(error instanceof DelayedTransfer);
      assert.deepEqual(JSON.parse(commandErrorText({}, error)).outcome, error.outcome);
      assert.match(error.outcome.tx, /^0x[0-9a-f]{64}$/);
      assert.deepEqual(error.outcome, { state: "delayed", chainKey: "base", tx: error.outcome.tx });
      return true;
    });
    assert.equal((await one("next")).reason, "daily cap 5 USD");
  }, true));

const onChain = (chainKey: string, chainId: number) => ({ chain: { kind: "evm" as const, chainId }, chainKey, address: ETH, symbol: "ETH", decimals: 18 });

test("a live transfer on a chain whose support tier is not live is refused before any signer job", () =>
  withLocalSender({ ENABLED_CHAINS: "base,zksync,monad", SUPPORT_TIERS: "base:dry_run", MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "25" }, async (send, chain, jobs) => {
    for (const [key, asset] of [["tier-base", onChain("base", 8453)], ["tier-zksync", onChain("zksync", 324)], ["tier-monad", onChain("monad", 143)]] as const) {
      const result = await send({ kind: "transfer", idempotencyKey: key, mode: "live", asset, to: DEST, amount: "1500000000000000" });
      assert.deepEqual([result.status, result.reason], ["skipped", "chain is not enabled for live sends"], key);
    }
    assert.equal(jobs.length, 0);
    assert.deepEqual(chain.sent, []);
  }));

test("a live swap without provider settings refuses before any signer job", () =>
  withLocalSender({ WHALE_BROADCAST: "true" }, async (send, chain, jobs) => {
    const sell = onChain("base", 8453);
    const buy = { ...sell, address: USDC, symbol: "USDC", decimals: 6 };
    const result = await send({ kind: "swap", idempotencyKey: "missing-provider", mode: "live", notionalUsd: 4, sell, buy, sellAmount: "1000000000000000", slippageBps: 50 });
    assert.equal(result.status, "skipped");
    assert.match(result.reason ?? "", /ZEROX_API_KEY/);
    assert.deepEqual(jobs, []);
    assert.deepEqual(chain.sent, []);
  }));

test("a live swap on a chain whose support tier is not live is refused before any signer job", () =>
  withLocalSender({ ENABLED_CHAINS: "base,zksync,monad", SUPPORT_TIERS: "base:dry_run", MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "25" }, async (send, chain, jobs) => {
    for (const [key, chainKey, chainId] of [["tier-swap-base", "base", 8453], ["tier-swap-zksync", "zksync", 324], ["tier-swap-monad", "monad", 143]] as const) {
      const sell = onChain(chainKey, chainId);
      const buy = { chain: { kind: "evm" as const, chainId }, chainKey, address: USDC, symbol: "USDC", decimals: 6 };
      const result = await send({ kind: "swap", idempotencyKey: key, mode: "live", notionalUsd: 4, sell, buy, sellAmount: "1000000000000000", slippageBps: 50 });
      assert.deepEqual([result.status, result.reason], ["skipped", "chain is not enabled for live sends"], key);
    }
    assert.equal(jobs.length, 0);
    assert.deepEqual(chain.sent, []);
    const config = loadConfig({ SUPPORT_TIERS: "base:dry_run", ENABLED_CHAINS: "base", TOKEN_SCREENING: "false", MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "25" });
    const executor = createExecutor(config, null, null);
    const sends: string[] = [];
    const { supportTierFor: _ignored, ...deps } = liveSwapDeps(sends);
    const report = await executor.execute(swapIntent("executor-tier", 6, 6), { ...deps, config });
    assert.deepEqual([report.decision, report.reason], ["skipped", "chain is not enabled for live sends"]);
    assert.deepEqual(sends, []);
  }));

test("a live transfer whose broadcast may have gone out keeps its tx hash in Postgres, so reconciliation keeps the reservation", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const schema = `t_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const databaseUrl = `${process.env.TEST_DATABASE_URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  try {
    await withLocalSender({ WHALE_BROADCAST: "true", DATABASE_URL: databaseUrl, MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "5" }, async (send) => {
      await assert.rejects(send({ kind: "transfer", idempotencyKey: "lost", mode: "live", asset: onBase(ETH, "ETH", 18), to: DEST, amount: "1500000000000000" }));
      const row = await admin.query(`SELECT status, tx_hash, outcome FROM ${schema}.spend_journal WHERE idempotency_key = $1`, ["lost"]);
      assert.equal(row.rows[0]?.status, "reserved");
      assert.match(String(row.rows[0]?.tx_hash), /^0x[0-9a-f]{64}$/);
      assert.equal(row.rows[0]?.outcome, "pending");
      const signed = await admin.query(`SELECT tx_hash, outcome, nonce::text AS nonce FROM ${schema}.signed_tx WHERE idempotency_key = $1`, ["lost"]);
      assert.deepEqual([signed.rows[0]?.tx_hash, signed.rows[0]?.outcome, signed.rows[0]?.nonce], [row.rows[0]?.tx_hash, "pending", "7"]);
      await admin.query(`UPDATE ${schema}.spend_journal SET reserved_at = now() - interval '1 hour'`);
      const actions: string[] = [];
      await reconcileReserved(databaseUrl, 10, async () => null, (entry) => actions.push(entry.action));
      assert.deepEqual(actions, ["keep"]);
      const after = await admin.query(`SELECT status FROM ${schema}.spend_journal WHERE idempotency_key = $1`, ["lost"]);
      assert.equal(after.rows[0]?.status, "reserved");
    }, true);
    await withLocalSender({ WHALE_BROADCAST: "true", DATABASE_URL: databaseUrl, MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "10" }, async (send, chain) => {
      await admin.query(`DROP TABLE ${schema}.signed_tx`);
      await assert.rejects(send({ kind: "transfer", idempotencyKey: "journal-fail", mode: "live", asset: onBase(ETH, "ETH", 18), to: DEST, amount: "1500000000000000" }), /tx journal failed/);
      assert.deepEqual(chain.sent, []);
      const released = await admin.query(`SELECT status FROM ${schema}.spend_journal WHERE idempotency_key = $1`, ["journal-fail"]);
      assert.equal(released.rows[0]?.status, "released");
    });
  } finally {
    await closeSpendPools();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

function swapIntent(key: string, sellDecimals: number, buyDecimals: number | null): SwapIntent {
  const pairMap = { pools: [], top: { poolAddress: "", dex: "whale-price", chainKey: "base", baseSymbol: "TKN", baseAddress: TKN, quoteSymbol: "USD", quoteAddress: "", liquidityUsd: 0, priceUsd: 1, baseDecimals: buyDecimals } };
  return {
    idempotencyKey: key,
    side: "buy",
    notionalUsd: 5,
    slippageBps: 50,
    token: { symbol: "TKN", address: TKN, decimals: buyDecimals, chain: { kind: "evm", chainId: 8453 }, chainKey: "base", pairMap },
    holdings: [{ symbol: "USDC", address: USDC, amount: 0, usd: 0, native: false, decimals: sellDecimals, chainKey: "base" }],
    hyperliquid: null,
    receivedAtMs: 0,
  };
}

function liveSwapDeps(sends: string[], settle: () => Promise<void> = async () => undefined): Partial<ExecutorDeps> & Pick<ExecutorDeps, "config" | "mode" | "spentTodayUsd" | "quoteHop" | "markPrice" | "send"> {
  return {
    config: { maxUsdPerTrade: 5, dailyUsdCap: 10, maxSlippageBps: 100, slippageHardMaxBps: 300, maxLeverage: 1, minLiquidityUsd: 75_000, killSwitch: false, enabledChainKeys: new Set(["base"]) },
    mode: "live",
    spentTodayUsd: 0,
    quoteHop: async () => ({ priceImpactPct: 0.1, feeUsd: 0.01, buyAmount: "5000000", signable: true }),
    markPrice: async () => null,
    send: async (request) => {
      await settle();
      sends.push(request.legs[0]?.sellAmount ?? "");
      return { venue: "chain", outcome: "landed", txs: [{ chainKey: "base", txHash: "0x01", from: "owner", to: "router", value: "0", outcome: "landed" }], held: null, shortfall: false };
    },
    readBalance: async () => 1_000_000,
    priceOf: () => 1,
    liquidityOf: async () => 1_000_000,
    readTokenDecimals: async () => 6,
    supportTierFor: () => "live",
  };
}

test("a native swap above the signing backstop stops before reservation and send", async () => {
  resetExecutorState();
  resetTokenDecimals();
  const sends: string[] = [];
  const intent = swapIntent("native-backstop", 18, 6);
  intent.holdings = [{ symbol: "ETH", address: ETH, amount: 0, usd: 0, native: true, decimals: 18, chainKey: "base" }];
  const deps = liveSwapDeps(sends);
  deps.config.maxValueWei = 1n;
  deps.recordSpend = async () => assert.fail("reserved before checking the signing backstop");
  const report = await execute(intent, deps);
  assert.equal(report.decision, "skipped");
  assert.equal(report.reason, "native value exceeds the signing policy");
  assert.deepEqual(sends, []);
});

test("a live swap sizes the sell from the chain's decimals and refuses a caller's sell decimals that differ", async () => {
  resetExecutorState();
  resetTokenDecimals();
  const sends: string[] = [];
  const lied = await execute(swapIntent("sell-lie", 12, 6), liveSwapDeps(sends) as ExecutorDeps);
  assert.equal(lied.decision, "skipped");
  assert.match(lied.reason, /USDC decimals 12 do not match the chain's 6/);
  assert.deepEqual(sends, []);
  const honest = await execute(swapIntent("sell-honest", 6, 6), liveSwapDeps(sends) as ExecutorDeps);
  assert.equal(honest.decision, "sent", honest.reason);
  assert.deepEqual(sends, ["5000000"]);
});

test("a live swap refuses a caller's buy decimals that differ from the chain's, and does not remember them", async () => {
  resetExecutorState();
  resetTokenDecimals();
  const sends: string[] = [];
  const lied = await execute(swapIntent("buy-lie", 6, 2), liveSwapDeps(sends) as ExecutorDeps);
  assert.match(lied.reason, /TKN decimals 2 do not match the chain's 6/);
  const later = await execute(swapIntent("buy-unstated", 6, null), liveSwapDeps(sends) as ExecutorDeps);
  assert.equal(later.decision, "sent", later.reason);
  assert.deepEqual(sends, ["5000000"]);
});

const JUNK = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

async function swapWithExtraHolding(key: string, extra: SwapIntent["holdings"][number]) {
  resetExecutorState();
  resetTokenDecimals();
  const sends: string[] = [];
  const base = swapIntent(key, 6, 6);
  const deps = { ...liveSwapDeps(sends), readTokenDecimals: async ({ address }: { address: string }) => (address.toLowerCase() === JUNK ? null : 6) };
  const report = await execute({ ...base, holdings: [...base.holdings, extra] }, deps as ExecutorDeps);
  return { report, sends };
}

test("a live swap drops a holding on the trade chain whose decimals cannot be read and trades from the rest", async () => {
  const { report, sends } = await swapWithExtraHolding("junk-on-chain", { symbol: "JUNK", address: JUNK, amount: 0, usd: 0, native: false, decimals: 18, chainKey: "base" });
  assert.equal(report.decision, "sent", report.reason);
  assert.deepEqual(sends, ["5000000"]);
});

test("a live swap drops a holding with no chain key whose decimals cannot be read on the trade chain", async () => {
  const { report, sends } = await swapWithExtraHolding("junk-no-chain", { symbol: "WETH", address: JUNK, amount: 0, usd: 0, native: false, decimals: 18 });
  assert.equal(report.decision, "sent", report.reason);
  assert.deepEqual(sends, ["5000000"]);
});

test("a live swap refuses when no holding's decimals can be read", async () => {
  resetExecutorState();
  resetTokenDecimals();
  const sends: string[] = [];
  const deps = { ...liveSwapDeps(sends), readTokenDecimals: async ({ address }: { address: string }) => (address === TKN ? 6 : null) };
  const report = await execute(swapIntent("none-readable", 6, 6), deps as ExecutorDeps);
  assert.equal(report.decision, "skipped");
  assert.match(report.reason, /USDC decimals could not be read from the chain/);
  assert.deepEqual(sends, []);
});

test("a live swap refuses when the buy token's decimals cannot be read", async () => {
  resetExecutorState();
  resetTokenDecimals();
  const sends: string[] = [];
  const deps = { ...liveSwapDeps(sends), readTokenDecimals: async ({ address }: { address: string }) => (address === TKN ? null : 6) };
  const report = await execute(swapIntent("buy-unread", 6, null), deps as ExecutorDeps);
  assert.equal(report.decision, "skipped");
  assert.match(report.reason, /TKN decimals could not be read from the chain/);
  assert.deepEqual(sends, []);
});

test("concurrent live swaps reserve the daily cap before sending", async () => {
  resetTokenDecimals();
  const config = loadConfig({ MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "10", ENABLED_CHAINS: "base", TOKEN_SCREENING: "false" });
  const executor = createExecutor(config, null, null);
  const sends: string[] = [];
  const overrides = { ...liveSwapDeps(sends, () => new Promise((resolve) => setTimeout(resolve, 20))), config };
  const reports = await Promise.all(["s1", "s2", "s3"].map((key) => executor.execute(swapIntent(key, 6, 6), overrides)));
  assert.equal(sends.length, 2, JSON.stringify(reports.map((report) => [report.decision, report.reason])));
  assert.equal(reports.filter((report) => report.reason === "daily cap 10 USD").length, 1);
});

test("solana mint decimals are read from the parsed mint account", async () => {
  resetTokenDecimals();
  const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk as Buffer));
    request.on("end", () => {
      const call = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; params: [string] };
      const data = call.params[0] === mint ? { program: "spl-token", parsed: { type: "mint", info: { decimals: 6 } }, space: 82 } : { program: "spl-token", parsed: { type: "account", info: {} }, space: 165 };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: { context: { slot: 1 }, value: { data, executable: false, lamports: 1, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rentEpoch: 0 } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const rpc = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal(await resolveTokenDecimals("solana", mint, { kind: "solana" }, rpc), 6);
    assert.equal(await resolveTokenDecimals("solana", solana.publicKey.toBase58(), { kind: "solana" }, rpc), null, "a token account is not a mint");
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("caps an agent sets apply to the next live transfer of a running sender on a fake chain, and clearing them makes it uncapped again", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-caps-"));
  const env = { WHALE_CAPS_FILE: path.join(dir, "caps.json"), WHALE_BROADCAST: "true" };
  try {
    await withLocalSender(env, async (send, chain, jobs) => {
      const transfer = (key: string) => send({ kind: "transfer", idempotencyKey: key, mode: "live", asset: onBase(ETH, "ETH", 18), to: DEST, amount: "1000000000000000" });
      runCaps(env, { action: "set", chain: "base", values: { perTx: 1 } });
      assert.deepEqual([(await transfer("chain-cap")).reason, jobs.length], ["notional exceeds 1 USD on base", 0]);
      runCaps(env, { action: "clear", chain: "base", all: false });
      runCaps(env, { action: "set", chain: null, values: { perTx: 2 } });
      assert.deepEqual([(await transfer("global-cap")).reason, jobs.length], ["notional exceeds 2 USD", 0]);
      runCaps(env, { action: "set", chain: null, values: { perTx: 5, daily: 4 } });
      assert.equal((await transfer("first")).status, "sent");
      assert.equal((await transfer("second")).reason, "daily cap 4 USD");
      runCaps(env, { action: "clear", chain: null, all: true });
      assert.equal((await transfer("uncapped")).status, "sent");
      assert.deepEqual([jobs.length, chain.sent.length], [2, 2]);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const CLI_TRANSFER = ["transfer", "--asset-chain", "base", "--asset-address", ETH, "--asset-symbol", "ETH", "--asset-decimals", "18"];

async function withCliSigner(env: Record<string, string>, run: (cli: (args: string[]) => Promise<unknown>, mcp: (name: string, args: Record<string, unknown>) => Promise<unknown>, chain: Chain, jobs: Job[]) => Promise<void>): Promise<void> {
  resetSendClients();
  resetTokenDecimals();
  const dir = mkdtempSync(path.join(tmpdir(), "whale-cli-live-"));
  const chain = await fakeChain();
  const jobs: Job[] = [];
  const stops: (() => void)[] = [];
  const keystore = path.join(dir, "keystore.json");
  writeFileSync(keystore, JSON.stringify({ evmAddress: evm.address, solanaAddress: solana.publicKey.toBase58() }));
  writeFileSync(path.join(dir, "keystore.token"), TOKEN);
  const full = { WHALE_SIGNER_KEYSTORE: keystore, WHALE_SIGNER_PORT: String(await freePort()), WHALE_CAPS_FILE: path.join(dir, "caps.json"), OWNER_WITHDRAW_ADDRESSES: DEST, RPC_URL_8453: chain.url, COINGECKO_API_BASE: chain.url, DEXSCREENER_API_BASE: chain.url, ...env };
  const open = async (opened: NodeJS.ProcessEnv) => {
    const session = await openLocalSignerSession(opened);
    if (session) stops.push(signEveryJob({ url: session.queueUrl }, jobs));
    return session;
  };
  const cli = async (args: string[]) => {
    const order = parseCommand(args);
    assert.ok("mode" in order && order.mode === "live" && (order.kind === "transfer" || order.kind === "swap"));
    return liveSendFromCli(order, full, () => undefined, open);
  };
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const session = await open(full);
    assert.ok(session);
    try {
      return await callTool({ executorUrl: "http://127.0.0.1:1", executorAuthToken: null, env: full, localSend: session.send }, name, args);
    } finally {
      await session.close();
    }
  };
  try {
    await run(cli, mcp, chain, jobs);
  } finally {
    for (const stop of stops) stop();
    await chain.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("cli transfer --live signs through whale-signer and, with WHALE_BROADCAST unset, sends nothing", () =>
  withCliSigner({}, async (cli, _mcp, chain, jobs) => {
    const result = (await cli([...CLI_TRANSFER, "--live", "--idempotency-key", "cli-t1", "--to", DEST, "--amount", "1000000000000000"])) as { kind: string; status: string; broadcast: boolean };
    assert.deepEqual([result.kind, result.status, result.broadcast], ["transfer", "signed", false], JSON.stringify(result));
    assert.deepEqual([jobs.length, chain.sent.length], [1, 0]);
  }));

test("cli transfer --live refuses a destination outside OWNER_WITHDRAW_ADDRESSES and an amount over a set cap, as the mcp transfer tool does", () =>
  withCliSigner({ MAX_USD_PER_TRADE: "1" }, async (cli, mcp, chain, jobs) => {
    const stranger = `0x${"33".repeat(20)}`;
    const asset = onBase(ETH, "ETH", 18);
    const cases = [
      { key: "outside", to: stranger, amount: "100000000000000", reason: "destination is not in OWNER_WITHDRAW_ADDRESSES" },
      { key: "over-cap", to: DEST, amount: "1000000000000000", reason: "notional exceeds 1 USD" },
    ];
    for (const item of cases) {
      const viaCli = await cli([...CLI_TRANSFER, "--live", "--idempotency-key", `cli-${item.key}`, "--to", item.to, "--amount", item.amount]);
      const viaMcp = await mcp("transfer", { idempotencyKey: `mcp-${item.key}`, asset, to: item.to, amount: item.amount, mode: "live" });
      assert.deepEqual(viaCli, viaMcp, item.key);
      assert.deepEqual([(viaCli as { status: string }).status, (viaCli as { reason: string }).reason], ["skipped", item.reason], item.key);
    }
    assert.deepEqual([jobs.length, chain.sent.length], [0, 0]);
  }));

test("a swap proposes exactly the authorized sell input or refuses before sending", async () => {
  resetExecutorState();
  const proposed: bigint[] = [];
  async function propose(sellAmount: string, price: number, balance: number, decimals = 6, declared = decimals) {
    const intent = commandIntent({
      kind: "swap", mode: "live", idempotencyKey: randomUUID(), sell: onBase(USDC, "USDC", declared),
      buy: onBase(TKN, "TKN", 6), sellAmount, slippageBps: 50, notionalUsd: 5,
    }, Date.now());
    const deps = liveSwapDeps([]);
    return execute(intent, {
      ...deps,
      config: { ...deps.config, maxUsdPerTrade: null, dailyUsdCap: null },
      priceOf: () => price,
      readBalance: async () => balance,
      readTokenDecimals: async ({ address }) => address === USDC ? decimals : 6,
      quoteHop: async (hop) => ({
        priceImpactPct: 0.1, feeUsd: 0, buyAmount: "5000000", provider: "kyberswap", quotedAtMs: Date.now(),
        raw: kyberData("0x01", { recipient: DEST, buyToken: TKN, minOut: 1n, sellToken: hop.sellAddress, sellAmount: BigInt(hop.sellAmount) }),
      }),
      send: async ({ legs }) => {
        const terms = swapTerms(legs[0]?.quote?.raw as Hex);
        assert.ok(terms?.provider === "kyberswap");
        const amount = terms.sellAmount;
        assert.equal(amount, BigInt(legs[0]!.sellAmount));
        proposed.push(amount);
        return landedSend();
      },
    });
  }
  const moved = await propose("5000000", 0.996, 1000);
  assert.equal(moved.decision, "sent", moved.reason);
  assert.deepEqual(proposed, [5000000n]);
  const precise = await propose("5000000000000000001", 1, 10, 18);
  assert.equal(precise.decision, "sent", precise.reason);
  assert.match((await propose("5000000", 1, 4.99)).reason, /insufficient/i);
  assert.match((await propose("5000000", 1, 10, 6, 9)).reason, /decimals/);
  for (const price of [0.99, 1.01]) assert.match((await propose("5000000", price, 1000)).reason, /notional/i);
  assert.deepEqual(proposed, [5000000n, 5000000000000000001n]);
});

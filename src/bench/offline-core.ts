import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { p2wpkh, Transaction } from "@scure/btc-signer";
import { raceProviderQuotes, resetProviderGuards } from "../aggregators.js";
import { RAW_TX_OPTIONS } from "../bitcoin/esplora.js";
import { verifiedBitcoinTransaction } from "../bitcoin/verify.js";
import { BTC_PARAMS, type BitcoinWallet, type Script } from "../bitcoin/wallet.js";
import { run, type Asset } from "../commands.js";
import { loadConfig, type AppConfig } from "../config.js";
import type { Holding, RouteQuote, SwapIntent } from "../domain.js";
import { createExecutorState, execute, type ExecutorDeps } from "../executor.js";
import { findToken, parseFindToken } from "../find-token.js";
import { buildPairMap } from "../pairs.js";
import { readPortfolio } from "../portfolio.js";
import { assess, parseReadiness, verdict, type ReadinessFacts } from "../readiness.js";
import { SkipBenchmarkError, type BenchmarkTask } from "./runner.js";

export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const WETH_BASE = "0x4200000000000000000000000000000000000006";
export const BENCH_OWNER = "0x000000000000000000000000000000000000dEaD";
export const BENCH_TOKEN = randomBytes(16).toString("hex");
const BASE_CHAIN = { kind: "evm" as const, chainId: 8453 };

const BTC_TX_FIXTURE = fileURLToPath(new URL("../../../test/fixtures/bitcoin/tx.hex", import.meta.url));
const BTC_PREV_FIXTURE = fileURLToPath(new URL("../../../test/fixtures/bitcoin/prev.hex", import.meta.url));

export const SELL_USDC: Asset = { chain: BASE_CHAIN, chainKey: "base", address: USDC_BASE, symbol: "USDC", decimals: 6 };
const BUY_WETH: Asset = { chain: BASE_CHAIN, chainKey: "base", address: WETH_BASE, symbol: "WETH", decimals: 18 };

const STUB_QUOTE: RouteQuote = {
  planId: "zeroex",
  kind: "aggregator",
  hops: ["USDC->WETH"],
  priceImpactPct: 0.08,
  feeUsd: 0.05,
  buyAmount: "4995000000000000",
  provider: "zeroex",
  gasUsd: 0.01,
  netOutputUsd: 9.94,
  signable: true,
  chain: BASE_CHAIN,
  chainKey: "base",
};

export function benchConfig(): AppConfig {
  return loadConfig({
    WHALE_BROADCAST: "false",
    ZEROX_API_KEY: "bench-zeroex-key",
    ONEINCH_API_KEY: "bench-oneinch-key",
    EXECUTOR_AUTH_TOKEN: BENCH_TOKEN,
    PROVIDER_BUDGET_PER_MINUTE: "100000",
    QUOTE_TIMEOUT_MS: "1000",
    QUOTE_DEADLINE_MS: "1000",
    RACE_GRACE_MS: "1",
  });
}

export function sampleIntent(key: string): SwapIntent {
  return {
    idempotencyKey: key,
    side: "buy",
    notionalUsd: 10,
    slippageBps: 50,
    token: {
      symbol: "WETH",
      address: WETH_BASE,
      decimals: 18,
      chain: BASE_CHAIN,
      chainKey: "base",
      pairMap: buildPairMap([
        {
          poolAddress: "0x0000000000000000000000000000000000001234",
          dex: "uniswap",
          chainKey: "base",
          baseSymbol: "WETH",
          baseAddress: WETH_BASE,
          quoteSymbol: "USDC",
          quoteAddress: USDC_BASE,
          liquidityUsd: 5_000_000,
          priceUsd: 2000,
          baseDecimals: 18,
          quotePriceUsd: 1,
        },
      ]),
    },
    holdings: [
      { symbol: "USDC", address: USDC_BASE, amount: 100, usd: 100, native: false, decimals: 6, chainKey: "base" },
    ],
    hyperliquid: null,
    receivedAtMs: 0,
  };
}

export function dryRunExecutorDeps(config: AppConfig): ExecutorDeps {
  return {
    config,
    mode: "dry_run",
    spentTodayUsd: 0,
    state: createExecutorState(),
    quoteHop: async () => ({ priceImpactPct: 0.05, feeUsd: 0.02, buyAmount: "4995000000000000", signable: true, provider: "zeroex" }),
    markPrice: async () => null,
    send: async () => {
      throw new Error("dry run never sends");
    },
  };
}

function quoteCoreRaceTask(): BenchmarkTask {
  let config: AppConfig;
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "api.0x.org") {
      return new Response(JSON.stringify({ liquidityAvailable: true, buyAmount: "4995000000000000" }), { status: 200 });
    }
    if (url.hostname === "api.1inch.com") {
      return new Response(JSON.stringify({ dstAmount: "4990000000000000" }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };
  return {
    id: "quote:core-race",
    category: "quote",
    surface: "core",
    mode: "offline",
    defaultIterations: 40,
    defaultWarmup: 5,
    async setup() {
      resetProviderGuards();
      config = benchConfig();
    },
    async run() {
      const result = await raceProviderQuotes(
        config,
        { sellAddress: USDC_BASE, buyAddress: WETH_BASE, sellAmount: "10000000", chain: BASE_CHAIN, sellDecimals: 6 },
        { spentUsd: 10, priceUsd: 2000, decimals: 18 },
        fetchImpl,
      );
      if (result.buyAmount !== "4995000000000000") throw new Error("unexpected quote output");
      return 1;
    },
  };
}

function quoteCommandTask(): BenchmarkTask {
  return {
    id: "quote:command-run",
    category: "quote",
    surface: "core",
    mode: "offline",
    defaultIterations: 200,
    defaultWarmup: 20,
    async run() {
      const result = await run(
        { kind: "quote", sell: SELL_USDC, buy: BUY_WETH, sellAmount: "10000000", taker: null, slippageBps: 50 },
        { quote: async () => STUB_QUOTE },
      );
      if (result.kind !== "quote" || result.status !== "quoted") throw new Error("quote command did not quote");
      return 1;
    },
  };
}

function swapDryRunTask(): BenchmarkTask {
  const swapLimits = { enabledChainKeys: new Set(["base"]), maxSlippageBps: 200, executionReserveBps: 20 };
  return {
    id: "swap:core-dry-run",
    category: "swap",
    surface: "core",
    mode: "offline",
    defaultIterations: 200,
    defaultWarmup: 20,
    async run(i) {
      const result = await run(
        { kind: "swap", idempotencyKey: `bench-dry-${i}`, sell: SELL_USDC, buy: BUY_WETH, sellAmount: "10000000", slippageBps: 50, mode: "dry_run" },
        { swapLimits, quote: async () => STUB_QUOTE },
      );
      if (result.kind !== "swap" || !("status" in result) || result.status !== "would_swap") throw new Error("dry-run swap failed");
      return 1;
    },
  };
}

function swapPaperTask(): BenchmarkTask {
  const swapLimits = { enabledChainKeys: new Set(["base"]), maxSlippageBps: 200, executionReserveBps: 20 };
  return {
    id: "swap:core-paper",
    category: "swap",
    surface: "core",
    mode: "offline",
    defaultIterations: 200,
    defaultWarmup: 20,
    async run(i) {
      const result = await run(
        { kind: "swap", idempotencyKey: `bench-paper-${i}`, sell: SELL_USDC, buy: BUY_WETH, sellAmount: "10000000", slippageBps: 50, mode: "paper" },
        { swapLimits, quote: async () => STUB_QUOTE },
      );
      if (result.kind !== "swap" || !("status" in result) || result.status !== "paper_fill") throw new Error("paper swap failed");
      return 1;
    },
  };
}

function swapExecutorCoreTask(): BenchmarkTask {
  let config: AppConfig;
  let deps: ExecutorDeps;
  return {
    id: "swap:executor-dry-run",
    category: "swap",
    surface: "executor",
    mode: "offline",
    defaultIterations: 100,
    defaultWarmup: 10,
    async setup() {
      config = benchConfig();
      deps = dryRunExecutorDeps(config);
    },
    async run(i) {
      const report = await execute(sampleIntent(`exec-core-${i}`), { ...deps, state: createExecutorState() });
      if (report.decision !== "would_send") throw new Error(`unexpected decision ${report.decision}`);
      return 1;
    },
  };
}

function transferCoreTask(): BenchmarkTask {
  return {
    id: "transfer:core-dry-run",
    category: "transfer",
    surface: "core",
    mode: "offline",
    defaultIterations: 200,
    defaultWarmup: 20,
    async run(i) {
      const result = await run({ kind: "transfer", idempotencyKey: `tx-${i}`, asset: SELL_USDC, to: BENCH_OWNER, amount: "1000000", mode: "dry_run" });
      if (result.kind !== "transfer" || result.status !== "would_send") throw new Error("transfer dry-run failed");
      return 1;
    },
  };
}

function portfolioCoreTask(): BenchmarkTask {
  const chains = ["base", "ethereum", "arbitrum", "solana"];
  const wallet = { evm: BENCH_OWNER, solana: "11111111111111111111111111111111" };
  const balance = async (chainKey: string, address: string): Promise<{ holdings: Holding[] }> => ({
    holdings: [
      { symbol: chainKey === "solana" ? "SOL" : "ETH", address, amount: 1.5, usd: 0, native: true, decimals: chainKey === "solana" ? 9 : 18, chainKey },
      ...(chainKey === "solana"
        ? [{ symbol: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", address, amount: 250, raw: "250000000", usd: 0, native: false, decimals: 6, chainKey }]
        : []),
    ],
  });
  const bitcoin = async () => ({
    kind: "bitcoin_wallet" as const,
    status: "read" as const,
    network: "bitcoin",
    address: "bc1qbench0000000000000000000000000000000000",
    confirmedSats: "100000",
    pendingSats: "0",
    usd: 95,
  });
  const prices = async () => (holding: Holding) => (holding.symbol === "ETH" ? 2500 : holding.symbol === "SOL" ? 150 : holding.symbol === "BTC" ? 95000 : 1);

  return {
    id: "portfolio:core-multi-chain",
    category: "portfolio",
    surface: "core",
    mode: "offline",
    defaultIterations: 150,
    defaultWarmup: 15,
    async run() {
      const result = await readPortfolio(chains, wallet, { balance, bitcoin, prices });
      if (result.status !== "read" || result.chains.length !== 5) throw new Error("portfolio read incomplete");
      return result.chains.length;
    },
  };
}

function tokenFindCoreTask(): BenchmarkTask {
  let config: AppConfig;
  const vendorBody = JSON.stringify({
    tokens: {
      "8453": [
        { address: USDC_BASE, symbol: "USDC", decimals: 6, name: "USD Coin" },
        { address: "0x0000000000000000000000000000000000000002", symbol: "USDC", decimals: 6, name: "Lookalike USDC" },
        { address: WETH_BASE, symbol: "WETH", decimals: 18, name: "Wrapped Ether" },
      ],
    },
  });
  const fetchImpl: typeof fetch = async () => new Response(vendorBody, { status: 200 });

  return {
    id: "token:core-find",
    category: "token",
    surface: "core",
    mode: "offline",
    defaultIterations: 150,
    defaultWarmup: 15,
    async setup() {
      config = benchConfig();
    },
    async run() {
      const req = parseFindToken({ chainKey: "base", symbol: "USDC" });
      const result = await findToken(config, req, fetchImpl);
      if (result.matches.length < 2 || result.matches[0]?.verified !== true) throw new Error("token lookup mismatch");
      return result.matches.length;
    },
  };
}

function verifyReadinessCoreTask(): BenchmarkTask {
  return {
    id: "verify:core-readiness",
    category: "verify",
    surface: "core",
    mode: "offline",
    defaultIterations: 200,
    defaultWarmup: 20,
    async run() {
      const parsed = parseReadiness({
        operation: "swap",
        chainKey: "base",
        asset: { address: USDC_BASE, symbol: "USDC", decimals: 6 },
        amount: "10000000",
      });
      const facts: ReadinessFacts = {
        operation: parsed.operation,
        chainKey: parsed.chain.key,
        asset: { address: parsed.asset.address, symbol: parsed.asset.symbol, decimals: 6, native: false },
        amount: parsed.amount,
        broadcast: false,
        signer: {
          kind: "ready",
          wallet: {
            address: BENCH_OWNER,
            balance: 50_000_000n,
            native: { symbol: "ETH", decimals: 18, balance: 10n ** 17n, reserve: 10n ** 15n },
            allowances: [{ spender: "0x0000000000000000000000000000000000005555", amount: 100_000_000n }],
          },
        },
        blockedChains: [],
        destination: null,
        usd: 10,
        caps: [{ cap: "perTx", chainKey: "base", limitUsd: 100, spentUsd: 0, layer: "env" }],
      };
      const result = verdict(assess(facts));
      if (!result.ready) throw new Error("expected readiness to pass");
      return 1;
    },
  };
}

function verifyBitcoinTxCoreTask(): BenchmarkTask {
  let signedHex = "";
  let unsigned: Uint8Array = new Uint8Array();
  let prevouts: { script: Uint8Array; sats: bigint }[] = [];
  let wallet: BitcoinWallet;

  return {
    id: "verify:core-btc-tx",
    category: "verify",
    surface: "core",
    mode: "offline",
    defaultIterations: 50,
    defaultWarmup: 5,
    async setup() {
      if (!existsSync(BTC_TX_FIXTURE) || !existsSync(BTC_PREV_FIXTURE)) {
        throw new SkipBenchmarkError("bitcoin verification fixture not found");
      }
      signedHex = readFileSync(BTC_TX_FIXTURE, "utf8").trim();
      const signedTx = Transaction.fromRaw(Buffer.from(signedHex, "hex"), RAW_TX_OPTIONS);
      const previous = Transaction.fromRaw(Buffer.from(readFileSync(BTC_PREV_FIXTURE, "utf8").trim(), "hex"), RAW_TX_OPTIONS);
      const spent = previous.getOutput(signedTx.getInput(0).index as number);
      prevouts = [{ script: spent.script as Uint8Array, sats: spent.amount as bigint }];
      unsigned = signedTx.toBytes(true, false);
      const publicKey = signedTx.getInput(0).finalScriptWitness?.[1] as Uint8Array;
      const pay = p2wpkh(publicKey, BTC_PARAMS.bitcoin);
      wallet = { network: "bitcoin", publicKey, script: pay.script as Script, address: pay.address as string };
    },
    async run() {
      const verified = verifiedBitcoinTransaction(signedHex, unsigned, prevouts, wallet);
      if (verified.byteLength === 0) throw new Error("empty verified tx");
      return 1;
    },
  };
}

export function offlineCoreTasks(): BenchmarkTask[] {
  return [
    quoteCoreRaceTask(),
    quoteCommandTask(),
    swapDryRunTask(),
    swapPaperTask(),
    swapExecutorCoreTask(),
    transferCoreTask(),
    portfolioCoreTask(),
    tokenFindCoreTask(),
    verifyReadinessCoreTask(),
    verifyBitcoinTxCoreTask(),
  ];
}

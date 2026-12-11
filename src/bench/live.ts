import { chainByKey } from "../chains.js";
import { commandDeps, quoteProviderConfigured, readAddressBalance, readWalletPortfolio } from "../command-callers.js";
import { run, type WalletCommand } from "../commands.js";
import { loadEnvConfig } from "../config/load.js";
import { findToken, parseFindToken } from "../find-token.js";
import { parseReadiness } from "../readiness.js";
import { readiness } from "../readiness-facts.js";
import { SkipBenchmarkError, type BenchmarkTask } from "./runner.js";

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH_BASE = "0x4200000000000000000000000000000000000006";
const PUBLIC_EVM_BURN = "0x000000000000000000000000000000000000dEaD";
const PUBLIC_SOL_SYSTEM = "11111111111111111111111111111111";

function liveFindTokenTask(id: string, chainKey: "base" | "solana", symbol: string): BenchmarkTask {
  let env: NodeJS.ProcessEnv = {};
  return {
    id,
    category: "token",
    surface: "live",
    mode: "live",
    defaultIterations: 5,
    defaultWarmup: 1,
    async setup(ctx) {
      env = ctx.env;
    },
    async run() {
      const result = await findToken(loadEnvConfig(env), parseFindToken({ chainKey, symbol }));
      if (result.unavailable.length > 0) throw new Error(result.unavailable.map((item) => item.reason).join("; "));
      if (result.matches.length === 0) throw new Error(`no token match for ${symbol} on ${chainKey}`);
      return result.matches.length;
    },
  };
}

function liveQuoteTask(): BenchmarkTask {
  let env: NodeJS.ProcessEnv = {};
  const command: WalletCommand = {
    kind: "quote",
    sell: { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: USDC_BASE, symbol: "USDC", decimals: 6 },
    buy: { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: WETH_BASE, symbol: "WETH", decimals: 18 },
    sellAmount: "10000000",
    taker: null,
    slippageBps: 50,
  };
  return {
    id: "live:quote-base-usdc-weth",
    category: "quote",
    surface: "live",
    mode: "live",
    defaultIterations: 5,
    defaultWarmup: 1,
    async setup(ctx) {
      env = ctx.env;
      if (!quoteProviderConfigured(env)) {
        throw new SkipBenchmarkError("no quote provider API key configured in env");
      }
    },
    async run() {
      const result = await run(command, commandDeps(env, command));
      if (result.kind !== "quote" || result.status !== "quoted") throw new Error("live quote did not return a quote");
      return 1;
    },
  };
}

function liveBalanceTask(): BenchmarkTask {
  let env: NodeJS.ProcessEnv = {};
  let chainKey = "";
  let address = "";
  return {
    id: "live:balance-rpc",
    category: "portfolio",
    surface: "live",
    mode: "live",
    defaultIterations: 5,
    defaultWarmup: 1,
    async setup(ctx) {
      env = ctx.env;
      const config = loadEnvConfig(env);
      for (const candidate of config.enabledChainKeys) {
        const spec = chainByKey(candidate);
        if (!spec || !env[spec.rpcEnv]) continue;
        if (spec.chain.kind === "evm") {
          chainKey = candidate;
          address = env.TURNKEY_EVM_ADDRESS?.trim() || PUBLIC_EVM_BURN;
          break;
        }
        if (spec.chain.kind === "solana") {
          chainKey = candidate;
          address = env.TURNKEY_SOLANA_ADDRESS?.trim() || PUBLIC_SOL_SYSTEM;
          break;
        }
      }
      if (!chainKey) throw new SkipBenchmarkError("no RPC_URL_* or SOLANA_RPC_URL configured in env");
    },
    async run() {
      const result = await readAddressBalance(env, chainKey, address);
      if (result.holdings.length === 0) throw new Error(result.reason ?? "balance read returned no holdings");
      return result.holdings.length;
    },
  };
}

function livePortfolioTask(): BenchmarkTask {
  let env: NodeJS.ProcessEnv = {};
  return {
    id: "live:portfolio-read",
    category: "portfolio",
    surface: "live",
    mode: "live",
    defaultIterations: 3,
    defaultWarmup: 1,
    async setup(ctx) {
      env = ctx.env;
      const hasWallet = Boolean(env.WHALE_SIGNER_KEYSTORE?.trim() || env.TURNKEY_EVM_ADDRESS?.trim() || env.TURNKEY_SOLANA_ADDRESS?.trim());
      if (!hasWallet) throw new SkipBenchmarkError("no wallet address or keystore configured for portfolio read");
    },
    async run() {
      const result = await readWalletPortfolio(env);
      if (result.status !== "read") throw new Error(result.reason);
      return result.chains.length;
    },
  };
}

function liveReadinessTask(): BenchmarkTask {
  let env: NodeJS.ProcessEnv = {};
  return {
    id: "live:verify-readiness",
    category: "verify",
    surface: "live",
    mode: "live",
    defaultIterations: 5,
    defaultWarmup: 1,
    async setup(ctx) {
      env = ctx.env;
    },
    async run() {
      const request = parseReadiness({
        operation: "swap",
        chainKey: "base",
        asset: { address: USDC_BASE, symbol: "USDC", decimals: 6 },
        amount: "10000000",
      });
      const result = await readiness(env, request);
      if (!Array.isArray(result.blockers)) throw new Error("readiness returned no blockers array");
      return 1;
    },
  };
}

export function liveTasks(): BenchmarkTask[] {
  return [
    liveFindTokenTask("live:token-find-lifi", "base", "USDC"),
    liveFindTokenTask("live:token-find-jupiter", "solana", "USDC"),
    liveQuoteTask(),
    liveBalanceTask(),
    livePortfolioTask(),
    liveReadinessTask(),
  ];
}

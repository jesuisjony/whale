import { CHAINS, QUOTE_ASSETS, chainByKey, evmFeeLimits, type QuoteAsset, type QuoteAssets } from "../chains.js";
import { kyberSupports } from "../aggregators.js";
import { SOLANA_BASE_PROGRAMS, hypercoreSellKey, weiEnv } from "../signing-policy.js";
import { chainAddressMap, reorgDepths, routerAllowlist, spendTimezone, splitList } from "./guard.js";
import { isSolanaAddress } from "../signer.js";
import { DEFAULT_KYBER_CLIENT_ID, type AppConfig, type ApprovalSeed } from "./types.js";
import { manifestFeeLimits, manifestRouters, parseDeploymentManifest } from "../deployment-manifest.js";
import { supportByChain } from "../support.js";
import { bitcoinConfig } from "./bitcoin.js";
import { BITCOIN_KEY } from "../bitcoin/wallet.js";
import { parsePqSchemes } from "../signature-schemes.js";
import { capsPath, readCaps, withCaps } from "../caps.js";
export type { AppConfig, ApprovalSeed, StrategyCap } from "./types.js";

function screeningEnabled(env: NodeJS.ProcessEnv, live: boolean): boolean {
  if (env.TOKEN_SCREENING === "false") return false;
  if (env.TOKEN_SCREENING === "true") return true;
  return live;
}

function taxCap(env: NodeJS.ProcessEnv): number {
  const raw = env.MAX_TOKEN_TAX;
  if (raw === undefined || raw === "") return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error("invalid MAX_TOKEN_TAX");
  return value;
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`invalid ${name}`);
  return value;
}

function capEnv(env: NodeJS.ProcessEnv, name: string): number | null {
  const raw = env[name];
  if (raw === undefined || raw === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number of USD`);
  return value;
}

function leverageEnv(env: NodeJS.ProcessEnv): number | null {
  const raw = env.MAX_PERP_LEVERAGE;
  if (raw === undefined || raw === "") return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 50) throw new Error("MAX_PERP_LEVERAGE must be a whole number from 1 to 50");
  return value;
}

function bridgeFeeEnv(env: NodeJS.ProcessEnv): number | null {
  const raw = env.MAX_BRIDGE_FEE_BPS;
  if (raw === undefined || raw === "") return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 10_000) throw new Error("MAX_BRIDGE_FEE_BPS must be a whole number of bps from 0 to 10000");
  return value;
}

function enabledKeys(env: NodeJS.ProcessEnv): Set<string> {
  const disabled = new Set(
    (env.DISABLED_CHAINS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
  const extra = (env.ENABLED_CHAINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const keys = new Set(CHAINS.filter((chain) => chain.enabledByDefault && !disabled.has(chain.key)).map((chain) => chain.key));
  for (const key of extra) {
    if (!chainByKey(key)) throw new Error(`unknown chain ${key}`);
    keys.add(key);
  }
  for (const key of disabled) keys.delete(key);
  keys.delete("blast");
  return keys;
}

function quoteAssetList(chainKey: string, list: unknown): QuoteAsset[] {
  const spec = chainByKey(chainKey);
  if (!spec || !Array.isArray(list)) throw new Error(`QUOTE_ASSET_ALLOWLIST_JSON has an invalid entry for ${chainKey}`);
  return list.map((row) => {
    const item = (typeof row === "object" && row !== null ? row : {}) as Partial<QuoteAsset>;
    const address = typeof item.address === "string" ? item.address : "";
    const valid = spec.chain.kind === "evm" ? /^0x[0-9a-fA-F]{40}$/.test(address) : spec.chain.kind === "solana" && isSolanaAddress(address);
    const decimals = item.decimals;
    if (!valid || typeof item.symbol !== "string" || item.symbol.length === 0 || typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
      throw new Error(`QUOTE_ASSET_ALLOWLIST_JSON has an invalid asset for ${chainKey}`);
    }
    return { address, symbol: item.symbol, decimals };
  });
}

function quoteAssets(env: NodeJS.ProcessEnv): QuoteAssets {
  if (env.QUOTE_DECIMALS_JSON) throw new Error("QUOTE_DECIMALS_JSON was replaced by QUOTE_ASSET_ALLOWLIST_JSON");
  if (!env.QUOTE_ASSET_ALLOWLIST_JSON) return QUOTE_ASSETS;
  const parsed: unknown = JSON.parse(env.QUOTE_ASSET_ALLOWLIST_JSON);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("QUOTE_ASSET_ALLOWLIST_JSON must be an object");
  const out: Record<string, readonly QuoteAsset[]> = { ...QUOTE_ASSETS };
  for (const [chainKey, list] of Object.entries(parsed)) out[chainKey] = quoteAssetList(chainKey, list);
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return withCaps(loadEnvConfig(env), readCaps(capsPath(env)));
}

export function loadEnvConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (env.AUTH_TOKEN) throw new Error("AUTH_TOKEN was split into EXECUTOR_AUTH_TOKEN and RESOLVER_AUTH_TOKEN. Set those and unset AUTH_TOKEN.");
  if (env.LISTING_TRADER_LIVE !== undefined) throw new Error("LISTING_TRADER_LIVE is closed");
  if (env.STRATEGY_CAPS_JSON !== undefined) throw new Error("STRATEGY_CAPS_JSON is closed");
  if (env.WITHDRAW_ENABLED !== undefined) throw new Error("WITHDRAW_ENABLED is closed");
  if (env.LIFI_LIVE === "true") throw new Error("LIFI_LIVE is closed until facet calldata can be verified");
  if (env.MAX_LEVERAGE !== undefined) throw new Error("MAX_LEVERAGE is renamed MAX_PERP_LEVERAGE");
  const maxLeverage = leverageEnv(env);
  const live = env.WHALE_BROADCAST === "true";
  const maxSlippageBps = intEnv(env, "MAX_SLIPPAGE_BPS", 100);
  const slippageHardMaxBps = env.SLIPPAGE_HARD_MAX_BPS ? intEnv(env, "SLIPPAGE_HARD_MAX_BPS", 0) : null;
  if (slippageHardMaxBps !== null && maxSlippageBps > slippageHardMaxBps) {
    throw new Error("MAX_SLIPPAGE_BPS exceeds SLIPPAGE_HARD_MAX_BPS");
  }
  const manifest = env.WALLET_DEPLOYMENT_MANIFEST_JSON ? parseDeploymentManifest(JSON.parse(env.WALLET_DEPLOYMENT_MANIFEST_JSON) as unknown) : null;
  const legacyRouters = routerAllowlist(env);
  const statedRouters = (raw: string) => Object.fromEntries(Object.entries(chainAddressMap(raw, "ROUTER_ALLOWLIST_JSON")).filter(([, list]) => list.length > 0));
  if (manifest && env.ROUTER_ALLOWLIST_JSON && JSON.stringify(manifestRouters(manifest)) !== JSON.stringify(statedRouters(env.ROUTER_ALLOWLIST_JSON))) {
    throw new Error("WALLET_DEPLOYMENT_MANIFEST_JSON and ROUTER_ALLOWLIST_JSON disagree on routers");
  }
  const maxValueWei = weiEnv(manifest ? manifest.maxValueWei : env.MAX_NATIVE_VALUE_WEI);
  if (manifest && env.MAX_NATIVE_VALUE_WEI && weiEnv(env.MAX_NATIVE_VALUE_WEI) !== maxValueWei) {
    throw new Error("WALLET_DEPLOYMENT_MANIFEST_JSON and MAX_NATIVE_VALUE_WEI disagree on the native value cap");
  }
  const feeLimits = manifest ? manifestFeeLimits(manifest) : evmFeeLimits(env.EVM_FEE_LIMITS_JSON);
  const limitsKey = (limits: object) => JSON.stringify(limits, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value));
  if (manifest && env.EVM_FEE_LIMITS_JSON && limitsKey(evmFeeLimits(env.EVM_FEE_LIMITS_JSON)) !== limitsKey(feeLimits)) {
    throw new Error("WALLET_DEPLOYMENT_MANIFEST_JSON and EVM_FEE_LIMITS_JSON disagree on EVM fee limits");
  }
  const rpcUrlsByChainKey = rpcLists(env);
  const rpcByChainKey: Record<string, string> = {};
  for (const [key, urls] of Object.entries(rpcUrlsByChainKey)) {
    if (urls[0]) rpcByChainKey[key] = urls[0];
  }
  let dexscreenerSlugOverrides: Record<string, string> = {};
  if (env.DEXSCREENER_CHAIN_SLUGS) {
    const parsed: unknown = JSON.parse(env.DEXSCREENER_CHAIN_SLUGS);
    if (typeof parsed !== "object" || parsed === null) throw new Error("DEXSCREENER_CHAIN_SLUGS must be an object");
    dexscreenerSlugOverrides = parsed as Record<string, string>;
  }
  return {
    live,
    killSwitch: env.KILL_SWITCH === "1" || env.KILL_SWITCH === "true",
    host: env.HOST || "127.0.0.1",
    port: intEnv(env, "PORT", 8788),
    maxUsdPerTrade: capEnv(env, "MAX_USD_PER_TRADE"),
    dailyUsdCap: capEnv(env, "DAILY_USD_CAP"),
    maxSlippageBps,
    slippageHardMaxBps,
    chainCaps: {},
    maxLeverage,
    minLiquidityUsd: intEnv(env, "MIN_LIQUIDITY_USD", 75_000),
    enabledChainKeys: enabledKeys(env),
    databaseUrl: env.DATABASE_URL ?? null,
    notifierUrl: env.NOTIFIER_WEBHOOK_URL ?? null,
    resolverUrl: env.RESOLVER_URL ?? null,
    zeroExBase: env.ZEROX_API_BASE ?? "https://api.0x.org",
    jupiterBase: env.JUPITER_API_BASE ?? "https://api.jup.ag/swap/v1",
    lifiBase: env.LIFI_API_BASE ?? "https://li.quest/v1",
    lifiLive: false,
    hyperliquidUrl: env.HYPERLIQUID_API_URL ?? "https://api.hyperliquid.xyz",
    binanceFuturesUrl: env.BINANCE_FUTURES_API_URL ?? "https://fapi.binance.com",
    jupiterImpactUnit: env.JUPITER_IMPACT_UNIT === "percent" ? "percent" : "fraction",
    liveLookupTimeoutMs: intEnv(env, "LIVE_LOOKUP_TIMEOUT_MS", 400),
    fullRefreshMs: intEnv(env, "FULL_REFRESH_MS", 24 * 60 * 60 * 1000),
    liquidityRefreshMs: intEnv(env, "LIQUIDITY_REFRESH_MS", 10 * 60 * 1000),
    refreshEnabled: env.REFRESH_ENABLED === "true",
    shortlistLimit: intEnv(env, "SHORTLIST_LIMIT", 200),
    quoteAssets: quoteAssets(env),
    coingeckoBase: env.COINGECKO_API_BASE ?? "https://api.coingecko.com/api/v3",
    priceRefreshMs: intEnv(env, "PRICE_REFRESH_MS", 30_000),
    priceMaxAgeMs: intEnv(env, "PRICE_MAX_AGE_MS", 90_000),
    priceTimeoutMs: intEnv(env, "PRICE_TIMEOUT_MS", 3_000),
    dexscreenerBase: env.DEXSCREENER_API_BASE ?? "https://api.dexscreener.com",
    withdrawAllowlist: (env.OWNER_WITHDRAW_ADDRESSES ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    bitcoin: bitcoinConfig(env),
    dexscreenerSlugOverrides,
    rpcByChainKey,
    rpcUrlsByChainKey,
    quoteTimeoutMs: intEnv(env, "QUOTE_TIMEOUT_MS", 350),
    quoteDeadlineMs: intEnv(env, "QUOTE_DEADLINE_MS", 500),
    firmTimeoutMs: intEnv(env, "FIRM_TIMEOUT_MS", 800),
    bridgeQuoteTimeoutMs: intEnv(env, "BRIDGE_QUOTE_TIMEOUT_MS", 3_000),
    quoteTtlMs: intEnv(env, "QUOTE_TTL_MS", 2_000),
    raceGraceMs: intEnv(env, "RACE_GRACE_MS", 60),
    raceSlippageBps: Math.min(intEnv(env, "RACE_SLIPPAGE_BPS", 50), maxSlippageBps),
    screenCacheMs: intEnv(env, "SCREEN_CACHE_MS", 10 * 60 * 1000),
    balanceCacheMs: intEnv(env, "BALANCE_CACHE_MS", 3_000),
    ...solanaFees(env),
    providerBudgetPerMinute: intEnv(env, "PROVIDER_BUDGET_PER_MINUTE", 30),
    providerFailureThreshold: intEnv(env, "PROVIDER_FAILURE_THRESHOLD", 3),
    providerOpenMs: intEnv(env, "PROVIDER_OPEN_MS", 30_000),
    maxBridgeUsd: capEnv(env, "MAX_BRIDGE_USD"),
    maxBridgeFeeBps: bridgeFeeEnv(env),
    dailyBridgeUsdCap: capEnv(env, "DAILY_BRIDGE_USD_CAP"),
    targetUsdcUsd: intEnv(env, "TARGET_USDC_USD", 20),
    targetNativeUsd: intEnv(env, "TARGET_NATIVE_USD", 2),
    executorAuthTokens: splitList(env.EXECUTOR_AUTH_TOKEN),
    resolverAuthTokens: splitList(env.RESOLVER_AUTH_TOKEN),
    strategies: {},
    listingRateLimitPerMin: intEnv(env, "LISTING_RATE_LIMIT_PER_MIN", 60),
    resolverTimeoutMs: intEnv(env, "RESOLVER_TIMEOUT_MS", 6_500),
    resolverFetchTimeoutMs: intEnv(env, "RESOLVER_FETCH_TIMEOUT_MS", 5_000),
    resolverMaxBodyBytes: intEnv(env, "RESOLVER_MAX_BODY_BYTES", 16 * 1024 * 1024),
    reconcileIntervalMs: intEnv(env, "RECONCILE_INTERVAL_MS", 5 * 60 * 1000),
    adminToken: env.ADMIN_TOKEN ?? null,
    withdrawEnabled: false,
    maxWithdrawAmount: capEnv(env, "MAX_WITHDRAW_AMOUNT"),
    maxWithdrawDailyAmount: capEnv(env, "MAX_WITHDRAW_DAILY_AMOUNT"),
    hypercoreSellLimits: hypercoreSellLimits(env),
    tokenRecoveryAllowlist: splitList(env.TOKEN_RECOVERY_ALLOWLIST),
    spendTimezone: spendTimezone(env.SPEND_TIMEZONE),
    minPoolAgeHours: intEnv(env, "MIN_POOL_AGE_HOURS", 24),
    minVolume24hUsd: intEnv(env, "MIN_VOLUME_24H_USD", 10_000),
    hyperliquidAccount: env.HYPERLIQUID_ACCOUNT_ADDRESS ?? null,
    allowHotApproval: env.ALLOW_HOT_APPROVAL === "true",
    screening: screeningEnabled(env, live),
    maxTokenTax: taxCap(env),
    confirmTimeoutMs: intEnv(env, "CONFIRM_TIMEOUT_MS", 30_000),
    reconcileAfterMinutes: intEnv(env, "RECONCILE_AFTER_MINUTES", 10),
    minExecutionSlippageBps: intEnv(env, "MIN_EXECUTION_SLIPPAGE_BPS", 20),
    routerAllowlist: manifest ? manifestRouters(manifest) : legacyRouters,
    reorgDepthByChainId: reorgDepths(env.REORG_DEPTH_JSON),
    zeroExSettlers: env.ZEROX_SETTLER_ALLOWLIST_JSON ? chainAddressMap(env.ZEROX_SETTLER_ALLOWLIST_JSON, "ZEROX_SETTLER_ALLOWLIST_JSON", /^0x[0-9a-fA-F]{40}$/) : {},
    supportByChain: supportByChain([...CHAINS.map((chain) => chain.key), BITCOIN_KEY], env.SUPPORT_TIERS),
    solanaProgramAllowlist: [...new Set([...SOLANA_BASE_PROGRAMS, ...splitList(env.SOLANA_PROGRAM_ALLOWLIST), ...(manifest?.solanaPrograms ?? [])])],
    pqSchemes: parsePqSchemes(env.WHALE_PQ_SCHEME),
    maxValueWei,
    evmFeeLimits: feeLimits,
    mevRpcByChainId: mevRpcs(env),
    jitoUrl: env.JITO_ENABLED === "true" ? (env.JITO_BLOCK_ENGINE_URL ?? "https://mainnet.block-engine.jito.wtf/api/v1/transactions") : null,
    oneInchBase: env.ONEINCH_API_BASE ?? "https://api.1inch.com",
    kyberBase: env.KYBER_API_BASE ?? "https://aggregator-api.kyberswap.com",
    veloraBase: env.VELORA_API_BASE ?? "https://api.velora.xyz",
    keys: {
      zeroEx: env.ZEROX_API_KEY ?? null,
      jupiter: env.JUPITER_API_KEY ?? null,
      lifi: env.LIFI_API_KEY ?? null,
      lifiIntegrator: env.LIFI_INTEGRATOR ?? null,
      oneInch: env.ONEINCH_API_KEY ?? null,
      okxKey: env.OKX_API_KEY ?? null,
      okxSecret: env.OKX_API_SECRET ?? null,
      okxPassphrase: env.OKX_API_PASSPHRASE ?? null,
      kyberClientId: env.KYBERSWAP_CLIENT_ID || DEFAULT_KYBER_CLIENT_ID,
      veloraPartner: env.VELORA_PARTNER ?? null,
      acrossKey: env.ACROSS_API_KEY ?? null,
      acrossIntegrator: env.ACROSS_INTEGRATOR_ID ?? null,
      relayKey: env.RELAY_API_KEY ?? null,
      debridgeToken: env.DEBRIDGE_ACCESS_TOKEN ?? null,
      goplus: env.GOPLUS_API_KEY ?? null,
      blockaid: env.BLOCKAID_API_KEY ?? null,
      coingecko: env.COINGECKO_API_KEY ?? null,
      binanceFuturesKey: env.BINANCE_FUTURES_API_KEY ?? null,
      binanceFuturesSecret: env.BINANCE_FUTURES_API_SECRET ?? null,
    },
    approvalSeed: approvalSeed(env),
  };
}

export function rpcListEnv(rpcEnv: string): string | null {
  return rpcEnv.includes("RPC_URL") ? rpcEnv.replace("RPC_URL", "RPC_URLS") : null;
}

export function rpcLists(env: NodeJS.ProcessEnv): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const chain of CHAINS) {
    const listEnv = rpcListEnv(chain.rpcEnv);
    const urls = [...new Set([env[chain.rpcEnv] ?? "", ...splitList(listEnv ? env[listEnv] : undefined)].filter(Boolean))];
    if (urls.length === 0 && chain.defaultRpc) urls.push(chain.defaultRpc);
    if (urls.length > 0) out[chain.key] = urls;
  }
  return out;
}

function solanaFees(env: NodeJS.ProcessEnv): { solanaMaxPriorityLamports: number; jitoTipLamports: number } {
  const solanaMaxPriorityLamports = intEnv(env, "SOLANA_MAX_PRIORITY_LAMPORTS", 1_000_000);
  const jitoTipLamports = intEnv(env, "JITO_TIP_LAMPORTS", 10_000);
  if (!Number.isInteger(solanaMaxPriorityLamports) || solanaMaxPriorityLamports < 0) throw new Error("invalid SOLANA_MAX_PRIORITY_LAMPORTS");
  if (!Number.isInteger(jitoTipLamports) || jitoTipLamports < 1_000) throw new Error("JITO_TIP_LAMPORTS must be at least 1000");
  if (jitoTipLamports > solanaMaxPriorityLamports) throw new Error("JITO_TIP_LAMPORTS exceeds SOLANA_MAX_PRIORITY_LAMPORTS");
  return { solanaMaxPriorityLamports, jitoTipLamports };
}

function hypercoreSellLimits(env: NodeJS.ProcessEnv): Record<string, bigint> {
  if (!env.HYPERCORE_SELL_LIMITS) return {};
  const parsed: unknown = JSON.parse(env.HYPERCORE_SELL_LIMITS);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("HYPERCORE_SELL_LIMITS must be an object");
  const out: Record<string, bigint> = {};
  for (const [key, value] of Object.entries(parsed)) {
    const asset = /^hypercore:(?:perp|spot):(0|[1-9]\d{0,4}):sold$/.exec(key)?.[1];
    if (asset === undefined || hypercoreSellKey(Number(asset)) !== key) throw new Error(`HYPERCORE_SELL_LIMITS key ${key} is not hypercore:perp:<0-9999>:sold or hypercore:spot:<10000-99999>:sold`);
    if (typeof value !== "string" || !/^\d+$/.test(value)) throw new Error(`HYPERCORE_SELL_LIMITS ${key} must be a whole number of 1e-8 units`);
    out[key] = BigInt(value);
  }
  return out;
}

function approvalSeed(env: NodeJS.ProcessEnv): ApprovalSeed[] {
  if (!env.APPROVAL_CACHE_JSON) return [];
  const parsed: unknown = JSON.parse(env.APPROVAL_CACHE_JSON);
  if (!Array.isArray(parsed)) throw new Error("APPROVAL_CACHE_JSON must be an array");
  return parsed.flatMap((row) => {
    if (typeof row !== "object" || row === null) return [];
    const item = row as Partial<ApprovalSeed>;
    if (typeof item.chainId !== "number" || typeof item.token !== "string" || typeof item.spender !== "string" || typeof item.owner !== "string" || typeof item.amount !== "string") {
      throw new Error("APPROVAL_CACHE_JSON row is invalid");
    }
    return [{ chainId: item.chainId, token: item.token, spender: item.spender, owner: item.owner, amount: item.amount }];
  });
}

// Worst case for one send: two legs, each waiting up to 3x CONFIRM_TIMEOUT_MS (the Solana bound; EVM is 2x),
// plus the firm build and a few RPC round trips per leg.
function mevRpcs(env: NodeJS.ProcessEnv): Record<number, string> {
  const out: Record<number, string> = {};
  for (const [name, value] of Object.entries(env)) {
    const match = /^MEV_RPC_URL_(\d+)$/.exec(name);
    if (match?.[1] && value) out[Number(match[1])] = value;
  }
  return out;
}

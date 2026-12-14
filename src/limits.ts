import type { ChainRef } from "./domain.js";
import { chainByEvmId, chainByKey, type QuoteAssets } from "./chains.js";
import { perTxRefusal, type ChainCaps } from "./caps.js";

export type LimitConfig = {
  maxValueWei?: bigint | null;
  maxUsdPerTrade: number | null;
  dailyUsdCap: number | null;
  maxSlippageBps: number;
  slippageHardMaxBps: number | null;
  chainCaps?: ChainCaps;
  maxLeverage: number | null;
  minLiquidityUsd: number;
  killSwitch: boolean;
  enabledChainKeys: ReadonlySet<string>;
  minExecutionSlippageBps?: number;
  quoteAssets?: QuoteAssets;
  spendTimezone?: string;
};

export type Liquidity = { source: "caller" | "whale"; usd: number | null };

export type LimitInput = {
  notionalUsd: number;
  slippageBps: number;
  leverage: number;
  spentTodayUsd: number;
  chain: ChainRef;
  chainKey: string;
  liquidity: Liquidity;
};

export type LimitDecision = { ok: true } | { ok: false; reason: string };

export const HYPERLIQUID_MIN_ORDER_USD = 10;

export function belowPerpMinimum(config: Pick<LimitConfig, "maxUsdPerTrade">, notionalUsd: number): string | null {
  const minimum = `hyperliquid perp orders need at least ${HYPERLIQUID_MIN_ORDER_USD} USD notional`;
  if (config.maxUsdPerTrade !== null && config.maxUsdPerTrade < HYPERLIQUID_MIN_ORDER_USD) return `${minimum}, and MAX_USD_PER_TRADE is ${config.maxUsdPerTrade}`;
  return notionalUsd >= HYPERLIQUID_MIN_ORDER_USD ? null : minimum;
}

export function checkLimits(config: LimitConfig, input: LimitInput): LimitDecision {
  if (config.killSwitch) return { ok: false, reason: "kill switch is on" };
  if (!config.enabledChainKeys.has(input.chainKey)) {
    return { ok: false, reason: `chain ${input.chainKey} is disabled` };
  }
  if (!(input.notionalUsd > 0)) return { ok: false, reason: "notional is not positive" };
  const overTrade = perTxRefusal(config, input.chainKey, input.notionalUsd);
  if (overTrade) return { ok: false, reason: overTrade };
  if (config.dailyUsdCap !== null && input.spentTodayUsd + input.notionalUsd > config.dailyUsdCap) {
    return { ok: false, reason: `daily cap ${config.dailyUsdCap} USD` };
  }
  if (input.slippageBps < 0 || input.slippageBps > config.maxSlippageBps) {
    return { ok: false, reason: `slippage exceeds ${config.maxSlippageBps} bps` };
  }
  if (config.slippageHardMaxBps !== null && input.slippageBps > config.slippageHardMaxBps) {
    return { ok: false, reason: `slippage exceeds hard max ${config.slippageHardMaxBps} bps` };
  }
  if (input.leverage > 1 && !(input.chain.kind === "hypercore" && input.chain.market === "perp")) {
    return { ok: false, reason: "leverage above 1 applies only to a HyperCore perp" };
  }
  if (input.chain.kind === "hypercore" && config.maxLeverage !== null && input.leverage > config.maxLeverage) {
    return { ok: false, reason: `leverage exceeds ${config.maxLeverage}` };
  }
  if (input.chain.kind !== "hypercore") {
    const { source, usd } = input.liquidity;
    if (usd === null && source === "whale") return { ok: false, reason: "liquidity unknown" };
    if (usd !== null && usd < config.minLiquidityUsd) return { ok: false, reason: `liquidity below ${config.minLiquidityUsd} USD` };
  }
  return { ok: true };
}

export function chainKeyFor(chain: ChainRef): string | undefined {
  if (chain.kind === "solana") return "solana";
  if (chain.kind === "hypercore") return "hypercore";
  return chainByEvmId(chain.chainId)?.key;
}

export function knownChain(chainKey: string): boolean {
  return chainByKey(chainKey) !== undefined;
}

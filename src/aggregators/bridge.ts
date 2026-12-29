import { addressKey, chainByKey } from "../chains.js";
import type { AppConfig } from "../config.js";
import { BRIDGE_PROVIDERS, USD_STABLES, isExecutableBridge, type BridgeProvider, type BridgeQuote, type BridgeRoute } from "../rebalance.js";
import type { Hex } from "viem";
import { z } from "zod";
import { BRIDGE_CONTRACTS, bridgeTerms, type ExecutableBridge } from "../signing-policy/bridge-terms.js";
import { bridgePair, SOLANA_CHAIN_ID } from "../signing-policy/bridge-tokens.js";
import { lifiStepRefusal } from "../signing-policy/lifi-steps.js";
import { withTimeout } from "../timeout.js";
import { acrossSchema, callProvider, lifiBridgeSchema, lifiHeaders, relayBridgeSchema } from "./shared.js";

export const ACROSS_BASE = "https://app.across.to/api";
export const RELAY_BASE = "https://api.relay.link";

type ChainIds = { from: number; to: number };
type QuoteMode = "plan" | "execute";
type Fetcher = (config: AppConfig, route: BridgeRoute, ids: ChainIds, fetchImpl: typeof fetch, signal: AbortSignal, mode: QuoteMode) => Promise<BridgeQuote | null>;
type Echo = { amountIn: string; recipient: string | null; amountOut: string; costsUsd: readonly string[] };

export type BridgeRouteEntry = { calls: true; solanaChainId: number | null; fetch: Fetcher } | { calls: false; reason: string };

export const BRIDGE_ROUTE_REGISTRY: Record<BridgeProvider, BridgeRouteEntry> = {
  lifi: { calls: true, solanaChainId: SOLANA_CHAIN_ID, fetch: quoteLifi },
  across: { calls: true, solanaChainId: null, fetch: quoteAcross },
  relay: { calls: true, solanaChainId: 792703809, fetch: quoteRelay },
  debridge: {
    calls: false,
    reason: "deBridge charges a fixed fee in the source chain's native coin outside the quoted output. This path has no native price, so the fee would be understated.",
  },
};

function providerChainId(entry: { solanaChainId: number | null }, chainKey: string): number | null {
  const chain = chainByKey(chainKey)?.chain;
  if (chain?.kind === "evm") return chain.chainId;
  if (chain?.kind === "solana") return entry.solanaChainId;
  return null;
}

function quoteFrom(provider: BridgeProvider, route: BridgeRoute, echo: Echo): BridgeQuote | null {
  if (echo.amountIn !== route.amount || !/^\d{1,78}$/.test(echo.amountOut)) return null;
  const { chainKey, address } = route.destination;
  if (echo.recipient !== null && addressKey(chainKey, echo.recipient) !== addressKey(chainKey, address)) return null;
  const costs = echo.costsUsd.map(Number);
  if (costs.some((cost) => !Number.isFinite(cost) || cost < 0)) return null;
  const price = route.buyPriceUsd ?? (USD_STABLES.has(route.buy.symbol) ? 1 : NaN);
  const outUsd = Number(echo.amountOut) * price / 10 ** route.buy.decimals;
  if (!Number.isFinite(outUsd) || outUsd <= 0) return null;
  const feeUsd = route.amountInUsd - outUsd + costs.reduce((sum, cost) => sum + cost, 0);
  const source = chainByKey(route.source.chainKey)?.chain;
  const destinationId = providerChainId({ solanaChainId: SOLANA_CHAIN_ID }, chainKey);
  const executable = isExecutableBridge(provider) && source?.kind === "evm" && destinationId !== null
    && Boolean(BRIDGE_CONTRACTS[source.chainId]?.[provider])
    && (provider === "lifi" || (destinationId !== SOLANA_CHAIN_ID && route.sell.symbol === route.buy.symbol))
    && bridgePair(source.chainId, route.sell.address, destinationId, route.buy.address) !== null;
  return { provider, executable, asset: route.sell.symbol, toAsset: route.buy.symbol, feeUsd: Math.round(feeUsd * 1e6) / 1e6, amountInUsd: route.amountInUsd, destination: route.destination };
}

function lifiUrl(config: AppConfig, route: BridgeRoute, ids: ChainIds): URL {
  const url = new URL(`${config.lifiBase}/quote`);
  url.searchParams.set("fromChain", String(ids.from));
  url.searchParams.set("toChain", String(ids.to));
  url.searchParams.set("fromToken", route.sell.address);
  const sol = ids.to === SOLANA_CHAIN_ID && route.buy.symbol === "SOL";
  url.searchParams.set("toToken", sol ? "11111111111111111111111111111111" : route.buy.address);
  url.searchParams.set("allowBridges", ids.to === SOLANA_CHAIN_ID || route.sell.symbol !== route.buy.symbol ? "mayan" : "across");
  if (route.sell.symbol !== route.buy.symbol) url.searchParams.set("allowExchanges", route.sell.symbol === "ETH" ? "1inch" : "none");
  url.searchParams.set("fromAmount", route.amount);
  url.searchParams.set("fromAddress", route.source.address);
  url.searchParams.set("toAddress", route.destination.address);
  if (config.keys.lifiIntegrator) url.searchParams.set("integrator", config.keys.lifiIntegrator);
  return url;
}

async function quoteLifi(config: AppConfig, route: BridgeRoute, ids: ChainIds, fetchImpl: typeof fetch, signal: AbortSignal, mode: QuoteMode): Promise<BridgeQuote | null> {
  const url = lifiUrl(config, route, ids);
  const parsed = lifiBridgeSchema.safeParse(await callProvider(config, "lifi-bridge", url.toString(), { headers: lifiHeaders(config) }, fetchImpl, signal));
  if (!parsed.success) return null;
  const { action, estimate } = parsed.data;
  const separate = (estimate.feeCosts ?? []).filter((fee) => fee.included === false).map((fee) => fee.amountUSD);
  const gas = (estimate.gasCosts ?? []).map((cost) => cost.amountUSD);
  const quote = quoteFrom("lifi", route, { amountIn: action.fromAmount, recipient: action.toAddress, amountOut: estimate.toAmount, costsUsd: [...separate, ...gas] });
  if (!quote?.executable) return quote;
  if (mode === "plan" && !("transactionRequest" in parsed.data) && !("tool" in parsed.data) && ids.to !== SOLANA_CHAIN_ID && USD_STABLES.has(route.buy.symbol)) return quote;
  return { ...quote, executable: lifiTransaction(parsed.data, route, ids) !== null };
}

function acrossRequest(config: AppConfig, route: BridgeRoute, ids: ChainIds): { url: string; headers: Record<string, string> } {
  const url = new URL(`${ACROSS_BASE}/swap/approval`);
  url.searchParams.set("tradeType", "exactInput");
  url.searchParams.set("amount", route.amount);
  url.searchParams.set("inputToken", route.sell.address);
  url.searchParams.set("outputToken", route.buy.address);
  url.searchParams.set("originChainId", String(ids.from));
  url.searchParams.set("destinationChainId", String(ids.to));
  url.searchParams.set("depositor", route.source.address);
  url.searchParams.set("recipient", route.destination.address);
  if (config.keys.acrossIntegrator) url.searchParams.set("integratorId", config.keys.acrossIntegrator);
  return { url: url.toString(), headers: config.keys.acrossKey ? { Authorization: `Bearer ${config.keys.acrossKey}` } : {} };
}

async function quoteAcross(config: AppConfig, route: BridgeRoute, ids: ChainIds, fetchImpl: typeof fetch, signal: AbortSignal, mode: QuoteMode): Promise<BridgeQuote | null> {
  const { url, headers } = acrossRequest(config, route, ids);
  const parsed = acrossSchema.safeParse(await callProvider(config, "across-bridge", url, { headers }, fetchImpl, signal));
  if (!parsed.success) return null;
  const gas = parsed.data.fees.originGas ? [parsed.data.fees.originGas.amountUsd] : [];
  const quote = quoteFrom("across", route, { amountIn: parsed.data.inputAmount, recipient: null, amountOut: parsed.data.expectedOutputAmount, costsUsd: gas });
  if (!quote?.executable || (mode === "plan" && !("swapTx" in parsed.data) && USD_STABLES.has(route.sell.symbol))) return quote;
  return { ...quote, executable: acrossTransaction(parsed.data, route, ids) !== null };
}

async function quoteRelay(config: AppConfig, route: BridgeRoute, ids: ChainIds, fetchImpl: typeof fetch, signal: AbortSignal): Promise<BridgeQuote | null> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.keys.relayKey) headers["x-api-key"] = config.keys.relayKey;
  const body = JSON.stringify({
    user: route.source.address,
    recipient: route.destination.address,
    originChainId: ids.from,
    destinationChainId: ids.to,
    originCurrency: route.sell.address,
    destinationCurrency: route.buy.address,
    amount: route.amount,
    tradeType: "EXACT_INPUT",
  });
  const parsed = relayBridgeSchema.safeParse(await callProvider(config, "relay-bridge", `${RELAY_BASE}/quote/v2`, { method: "POST", headers, body }, fetchImpl, signal));
  if (!parsed.success) return null;
  const { details, fees } = parsed.data;
  const gas = fees.gas ? [fees.gas.amountUsd] : [];
  return quoteFrom("relay", route, { amountIn: details.currencyIn.amount, recipient: details.recipient, amountOut: details.currencyOut.amount, costsUsd: gas });
}

function settled(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(null);
    signal.addEventListener("abort", () => resolve(null), { once: true });
  });
}

export async function fetchBridgeQuotes(config: AppConfig, route: BridgeRoute, fetchImpl: typeof fetch = fetch, mode: QuoteMode = "execute"): Promise<BridgeQuote[]> {
  const quotes = await Promise.all(
    BRIDGE_PROVIDERS.map(async (provider) => {
      const entry = BRIDGE_ROUTE_REGISTRY[provider];
      if (!entry.calls) return null;
      const from = providerChainId(entry, route.source.chainKey);
      const to = providerChainId(entry, route.destination.chainKey);
      if (from === null || to === null) return null;
      return withTimeout(config.bridgeQuoteTimeoutMs, (signal) => Promise.race([entry.fetch(config, route, { from, to }, fetchImpl, signal, mode), settled(signal)])).catch(() => null);
    }),
  );
  return quotes.filter((quote): quote is BridgeQuote => quote !== null);
}

export type BridgeCall = { minimum?: bigint; to: Hex; data: Hex; value: bigint; gas: bigint | null };

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/).transform((value) => value as Hex);
const quantity = z.union([z.string().regex(/^(0x[0-9a-fA-F]+|\d+)$/), z.number().int().nonnegative()]).transform((value) => BigInt(value));
const lifiCallSchema = z.object({ tool: z.enum(["across", "mayan"]).optional(), estimate: z.object({ toAmountMin: z.string().regex(/^[1-9]\d{0,77}$/).optional() }).optional(), transactionRequest: z.object({ to: hex, data: hex, value: quantity.optional(), gasLimit: quantity.optional() }).loose() }).loose();
const acrossCallSchema = z.object({ swapTx: z.object({ to: hex, data: hex, value: quantity.optional(), gas: quantity.optional() }).loose() }).loose();

function lifiTransaction(body: unknown, route: BridgeRoute, ids: ChainIds): BridgeCall | null {
  const result = lifiCallSchema.safeParse(body);
  if (!result.success) return null;
  const { transactionRequest, estimate } = result.data;
  const { to, data, gasLimit, value = 0n } = transactionRequest;
  const precision = route.sell.symbol === route.buy.symbol ? 1n : 10n ** BigInt(Math.max(0, route.buy.decimals - 8));
  const minimum = estimate?.toAmountMin ? BigInt(estimate.toAmountMin) / precision * precision : undefined;
  return boundCall("lifi", route, ids, { to, data, value, minimum, gas: gasLimit && gasLimit > 0n ? gasLimit : null });
}

function acrossTransaction(body: unknown, route: BridgeRoute, ids: ChainIds): BridgeCall | null {
  const parsed = acrossCallSchema.safeParse(body);
  if (!parsed.success) return null;
  const { to, data, value = 0n, gas } = parsed.data.swapTx;
  return boundCall("across", route, ids, { to, data, value, gas: gas && gas > 0n ? gas : null });
}

function boundCall(provider: ExecutableBridge, route: BridgeRoute, ids: ChainIds, call: BridgeCall): BridgeCall | null {
  const { to, data, value, minimum } = call;
  if (to.toLowerCase() !== BRIDGE_CONTRACTS[ids.from]?.[provider]?.toLowerCase()) return null;
  const terms = bridgeTerms(data, ids.from, value);
  if (!terms || terms.provider !== provider || terms.destinationChainId !== BigInt(ids.to) || terms.destinationCall) return null;
  const key = (address: string) => addressKey(route.destination.chainKey, address);
  if (key(terms.recipient) !== key(route.destination.address) || key(terms.outputToken) !== key(route.buy.address)) return null;
  if (terms.refund.toLowerCase() !== route.source.address.toLowerCase() || terms.charge.token.toLowerCase() !== route.sell.address.toLowerCase() || terms.charge.amount !== BigInt(route.amount)) return null;
  if (value !== (route.sell.symbol === "ETH" ? terms.charge.amount : 0n)) return null;
  if (terms.steps.length && lifiStepRefusal(ids.from, terms.steps, terms.charge)) return null;
  if (provider === "lifi" && (terms.exclusivity || BigInt(terms.exclusiveRelayer))) return null;
  if (minimum !== undefined && (minimum === 0n || terms.minOutput < minimum)) return null;
  return call;
}

export async function firmBridgeCall(config: AppConfig, provider: ExecutableBridge, route: BridgeRoute, fetchImpl: typeof fetch = fetch): Promise<BridgeCall | null> {
  const entry = BRIDGE_ROUTE_REGISTRY[provider];
  if (!entry.calls) return null;
  const from = providerChainId(entry, route.source.chainKey);
  const to = providerChainId(entry, route.destination.chainKey);
  if (from === null || to === null) return null;
  return withTimeout(config.bridgeQuoteTimeoutMs, async (signal) => {
    if (provider === "lifi") {
      const url = lifiUrl(config, route, { from, to });
      const body = await callProvider(config, "lifi-bridge", url.toString(), { headers: lifiHeaders(config) }, fetchImpl, signal);
      return lifiTransaction(body, route, { from, to });
    }
    const { url, headers } = acrossRequest(config, route, { from, to });
    const body = await callProvider(config, "across-bridge", url, { headers }, fetchImpl, signal);
    return acrossTransaction(body, route, { from, to });
  }).catch(() => null);
}

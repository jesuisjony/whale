import { addressFitsChain } from "./balances.js";
import { CHAINS, addressKey, bridgeAsset, chainByKey, type QuoteAsset, type QuoteAssets } from "./chains.js";
import type { AppConfig } from "./config.js";
import type { Asset } from "./commands.js";
import type { PriceOf } from "./prices.js";
import { holdingOf, isNativeAsset, usdPrices } from "./usd-prices.js";
import type { ExecutableBridge } from "./signing-policy/bridge-terms.js";

export const BRIDGE_PROVIDERS = ["lifi", "across", "relay", "debridge"] as const;

export type BridgeProvider = (typeof BRIDGE_PROVIDERS)[number];

export type ChainAddress = { chainKey: string; address: string };

export function isExecutableBridge(provider: BridgeProvider): provider is ExecutableBridge {
  return provider === "lifi" || provider === "across";
}

type QuoteInput = {
  asset?: string;
  toAsset?: string;
  executable?: boolean;
  provider: BridgeProvider;
  feeUsd: number;
  amountInUsd: number;
  destination: ChainAddress;
};

export type BridgeQuote = QuoteInput & { executable: boolean };

export type BridgeRequest = { fromChainKey: string; destination: ChainAddress; asset: string; toAsset?: string; amount: string };

export type BridgePolicy = {
  enabledChainKeys: ReadonlySet<string>;
  allowlist: readonly ChainAddress[];
  senders: readonly ChainAddress[];
  assets: QuoteAssets;
  prices?: (native: Asset[]) => Promise<PriceOf>;
  maxBridgeUsd: number | null;
  maxFeeBps: number | null;
  dailyBridgeCap: number | null;
};

export type BridgeRoute = {
  source: ChainAddress;
  destination: ChainAddress;
  sell: QuoteAsset;
  buy: QuoteAsset;
  buyPriceUsd?: number;
  amount: string;
  amountInUsd: number;
};

export const USD_STABLES: ReadonlySet<string> = new Set(["USDC", "USDT"]);

export function chainAddresses(enabledChainKeys: ReadonlySet<string>, addresses: readonly string[]): ChainAddress[] {
  return CHAINS.filter((chain) => enabledChainKeys.has(chain.key)).flatMap((chain) =>
    addresses.filter((address) => addressFitsChain(chain.key, address)).map((address) => ({ chainKey: chain.key, address })),
  );
}

export function bridgeLimits(config: AppConfig, fetchImpl: typeof fetch = fetch, priceOf?: PriceOf) {
  return {
    enabledChainKeys: config.enabledChainKeys,
    assets: config.quoteAssets,
    maxBridgeUsd: config.maxBridgeUsd,
    maxFeeBps: config.maxBridgeFeeBps,
    dailyBridgeCap: config.dailyBridgeUsdCap,
    async prices(native: Asset[]) {
      if (priceOf && native.every((asset) => priceOf(holdingOf(asset)) !== null)) return priceOf;
      return usdPrices(config, native, fetchImpl);
    },
  };
}

export async function bridgeValuation(request: BridgeRequest, policy: Pick<BridgePolicy, "assets" | "prices">) {
  const { fromChainKey, destination, asset, toAsset = asset } = request;
  const source = chainByKey(fromChainKey);
  const target = chainByKey(destination.chainKey);
  const sell = bridgeAsset(policy.assets, fromChainKey, asset);
  const buy = bridgeAsset(policy.assets, destination.chainKey, toAsset);
  if (!source || !sell || (!USD_STABLES.has(asset) && asset !== "ETH")) return { error: `${asset} is not a bridge source asset on ${fromChainKey}` };
  if (!target || !buy || (!USD_STABLES.has(toAsset) && toAsset !== target.nativeSymbol)) return { error: `${toAsset} is not a bridge destination asset on ${destination.chainKey}` };
  const input = { ...sell, chainKey: source.key, chain: source.chain };
  const output = { ...buy, chainKey: target.key, chain: target.chain };
  const native = [input, output].filter(isNativeAsset);
  const priceOf = native.length ? await policy.prices?.(native) : undefined;
  function price(token: Asset) {
    const unit = isNativeAsset(token) ? priceOf?.(holdingOf(token)) : 1;
    return unit && Number.isFinite(unit) && unit > 0 ? unit : null;
  }
  const unit = price(input);
  const amountInUsd = unit === null ? null : Number(request.amount) / 10 ** sell.decimals * unit;
  return { sell, buy, amountInUsd, buyPriceUsd: asset === toAsset ? unit : price(output) };
}

export async function bridgeRoute(request: BridgeRequest, policy: BridgePolicy): Promise<{ kind: "route"; route: BridgeRoute } | { kind: "refused"; reason: string }> {
  const refuse = (reason: string) => ({ kind: "refused" as const, reason });
  const { fromChainKey, destination } = request;
  for (const chainKey of [fromChainKey, destination.chainKey]) {
    if (!policy.enabledChainKeys.has(chainKey)) return refuse(`${chainKey} is not enabled`);
  }
  if (fromChainKey === destination.chainKey) return refuse("the source and destination chains are the same");
  if (!addressFitsChain(destination.chainKey, destination.address)) return refuse(`the destination is not a ${destination.chainKey} address`);
  if (!listed(policy.allowlist, destination)) return refuse("the destination is not on the owner allowlist");
  const source = policy.senders.find((sender) => sender.chainKey === fromChainKey);
  if (!source) return refuse(`no hot wallet address is configured for ${fromChainKey}`);
  const value = await bridgeValuation(request, policy);
  if (value.error !== undefined) return refuse(value.error);
  const { sell, buy, amountInUsd, buyPriceUsd } = value;
  if (amountInUsd === null) return refuse(`no USD price for ${sell.symbol}`);
  if (buyPriceUsd === null) return refuse(`no USD price for ${buy.symbol}`);
  if (!Number.isFinite(amountInUsd) || amountInUsd <= 0) return refuse("invalid bridge amount");
  if (policy.maxBridgeUsd !== null && amountInUsd > policy.maxBridgeUsd) return refuse(`${amountInUsd} USD is over the ${policy.maxBridgeUsd} USD bridge cap`);
  return { kind: "route", route: { source, destination, sell, buy, buyPriceUsd, amount: request.amount, amountInUsd } };
}

export type RebalancePlan =
  | { kind: "skip"; reason: string; quote: null }
  | { kind: "would_send"; reason: string; quote: BridgeQuote; executableAlternative: BridgeQuote | null; broadcast: false };

export function planRebalance(input: {
  asset?: string;
  toAsset?: string;
  quotes: readonly QuoteInput[];
  maxBridgeUsd: number | null;
  maxFeeBps: number | null;
  spentBridgeUsd: number;
  dailyBridgeCap: number | null;
  ownAddresses: readonly ChainAddress[];
  allowlist: readonly ChainAddress[];
}): RebalancePlan {
  if (input.allowlist.length === 0) return { kind: "skip", reason: "bridge allowlist is empty", quote: null };
  const requested = input.toAsset ?? input.asset;
  const usable = input.quotes.filter((quote) => {
    if (input.asset && quote.asset !== input.asset) return false;
    if (requested && (quote.toAsset ?? quote.asset) !== requested) return false;
    if (!listed(input.ownAddresses, quote.destination) || !listed(input.allowlist, quote.destination)) return false;
    if (!(quote.amountInUsd > 0) || (input.maxBridgeUsd !== null && quote.amountInUsd > input.maxBridgeUsd)) return false;
    const feeBps = (quote.feeUsd / quote.amountInUsd) * 10_000;
    return Number.isFinite(feeBps) && (input.maxFeeBps === null || feeBps <= input.maxFeeBps) && quote.feeUsd >= 0;
  });
  const ranked = usable.sort((a, b) => a.feeUsd - b.feeUsd).map((quote) => ({
    ...quote,
    executable: quote.executable === true && isExecutableBridge(quote.provider),
  }));
  const next = ranked[0];
  if (!next) return { kind: "skip", reason: "no bridge quote inside the fee cap and allowlist", quote: null };
  if (input.dailyBridgeCap !== null && input.spentBridgeUsd + next.amountInUsd > input.dailyBridgeCap) {
    return { kind: "skip", reason: "bridge daily cap", quote: null };
  }
  const executableAlternative = next.executable ? null : ranked.find((quote) =>
    quote.executable && quote.amountInUsd === next.amountInUsd && listed([next.destination], quote.destination)
    && quote.asset === next.asset && (quote.toAsset ?? quote.asset) === (next.toAsset ?? next.asset)
  ) ?? null;
  return {
    kind: "would_send",
    reason: `${next.provider}${next.executable ? "" : " (quote-only)"} fee ${next.feeUsd} USD`,
    quote: next,
    executableAlternative,
    broadcast: false,
  };
}

export function listed(list: readonly ChainAddress[], target: ChainAddress): boolean {
  const key = addressKey(target.chainKey, target.address);
  return list.some((item) => item.chainKey === target.chainKey && addressKey(item.chainKey, item.address) === key);
}

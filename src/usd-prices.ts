import { z } from "zod";
import { NATIVE_SELL } from "./signing-policy/native-value.js";
import { addressKey, chainByKey, dexscreenerSlugMap } from "./chains.js";
import type { Asset } from "./commands.js";
import type { AppConfig } from "./config.js";
import type { Holding } from "./domain.js";
import { coingeckoLoader, createPriceCache, pricedHoldings, type PriceOf } from "./prices.js";
import { WSOL_MINT } from "./signing-policy/constants.js";
import { withTimeout } from "./timeout.js";
import { readVendorText, vendorResponse } from "./vendor-fetch.js";

export function isNativeAsset(asset: Pick<Asset, "chainKey" | "address">): boolean {
  return chainByKey(asset.chainKey)?.chain.kind === "solana" ? asset.address === WSOL_MINT : NATIVE_SELL.has(asset.address.toLowerCase());
}

export function holdingOf(asset: Asset): Holding {
  const native = isNativeAsset(asset);
  return { symbol: asset.symbol, address: asset.address, amount: 0, usd: 0, native, chainKey: asset.chainKey, ...(asset.decimals === null ? {} : { decimals: asset.decimals }) };
}

const dexPairs = z.array(z.object({ baseToken: z.object({ address: z.string() }).loose(), priceUsd: z.string().optional(), liquidity: z.object({ usd: z.number().optional() }).loose().optional() }).loose());

async function dexscreenerPrice(config: AppConfig, asset: Asset, fetchImpl: typeof fetch): Promise<number | null> {
  const slug = [...dexscreenerSlugMap(config.dexscreenerSlugOverrides)].find(([, chainKey]) => chainKey === asset.chainKey)?.[0];
  if (!slug) return null;
  const pairs = await withTimeout(config.priceTimeoutMs, async (signal) => {
    const response = await vendorResponse(fetchImpl, `${config.dexscreenerBase.replace(/\/$/, "")}/token-pairs/v1/${encodeURIComponent(slug)}/${encodeURIComponent(asset.address)}`, { signal });
    return response.ok ? dexPairs.parse(JSON.parse(await readVendorText(response))) : [];
  }).catch(() => []);
  const own = addressKey(asset.chainKey, asset.address);
  const deepest = pairs.filter((pair) => addressKey(asset.chainKey, pair.baseToken.address) === own).sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
  const usd = Number(deepest?.priceUsd);
  return Number.isFinite(usd) && usd > 0 ? usd : null;
}

export async function usdPrices(config: AppConfig, assets: readonly Asset[], fetchImpl: typeof fetch = fetch): Promise<PriceOf> {
  const prices = createPriceCache(coingeckoLoader(config, pricedHoldings(assets.map(holdingOf), config.enabledChainKeys), fetchImpl), config.priceMaxAgeMs);
  await prices.refresh().catch(() => undefined);
  const fallback = new Map<string, number | null>();
  for (const asset of assets) {
    if (prices.priceOf(holdingOf(asset)) === null && !isNativeAsset(asset)) fallback.set(addressKey(asset.chainKey, asset.address), await dexscreenerPrice(config, asset, fetchImpl));
  }
  return (holding) => prices.priceOf(holding) ?? (holding.chainKey ? (fallback.get(addressKey(holding.chainKey, holding.address)) ?? null) : null);
}

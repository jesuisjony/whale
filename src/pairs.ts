import { z } from "zod";
import { addressFitsChain } from "./balances.js";
import { addressKey, dexscreenerSlugMap, quoteAssetOf } from "./chains.js";
import type { AppConfig } from "./config.js";
import { withTimeout } from "./timeout.js";
import { readVendorText, vendorResponse } from "./vendor-fetch.js";
import type { PairMap, Pool } from "./domain.js";

export function buildPairMap(pools: readonly Pool[]): PairMap {
  const sorted = pools.slice().sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  return { pools: sorted, top: sorted[0] ?? null };
}

type PairConfig = Pick<AppConfig, "dexscreenerBase" | "dexscreenerSlugOverrides" | "priceTimeoutMs" | "quoteAssets">;

export async function readPairs(config: PairConfig, chainKey: string, address: string, fetchImpl: typeof fetch) {
  const slugs = dexscreenerSlugMap(config.dexscreenerSlugOverrides);
  const slug = [...slugs].reverse().find(([, key]) => key === chainKey)?.[0];
  if (!slug) return null;
  const base = config.dexscreenerBase.replace(/\/$/, "");
  return withTimeout(config.priceTimeoutMs, async (signal) => {
    const url = `${base}/token-pairs/v1/${encodeURIComponent(slug)}/${encodeURIComponent(address)}`;
    const response = await vendorResponse(fetchImpl, url, { signal });
    if (!response.ok) return null;
    const pairs: unknown = JSON.parse(await readVendorText(response));
    return { slug, pairs };
  });
}

const token = z.object({ address: z.string(), symbol: z.string().min(1).max(64) });
const price = z.union([z.string(), z.number()]).transform(Number).pipe(z.number().positive()).nullable().catch(null);
const pairSchema = z.object({
  chainId: z.string(),
  pairAddress: z.string().min(1).max(128),
  dexId: z.string().max(64).optional(),
  baseToken: token,
  quoteToken: token,
  liquidity: z.object({ usd: z.number().positive() }),
  priceUsd: price,
  priceNative: price,
});

export async function resolvePairs(config: PairConfig, chainKey: string, address: string, fetchImpl: typeof fetch = fetch): Promise<PairMap> {
  if (!addressFitsChain(chainKey, address)) return buildPairMap([]);
  const found = await readPairs(config, chainKey, address, fetchImpl).catch(() => null);
  if (!found || !Array.isArray(found.pairs)) return buildPairMap([]);
  const target = addressKey(chainKey, address);
  const pools: Pool[] = [];
  const seen = new Set<string>();
  for (const row of found.pairs) {
    const pair = pairSchema.safeParse(row).data;
    if (!pair || pair.chainId !== found.slug) continue;
    const forward = addressKey(chainKey, pair.baseToken.address) === target;
    const base = forward ? pair.baseToken : pair.quoteToken;
    const quote = forward ? pair.quoteToken : pair.baseToken;
    if (addressKey(chainKey, base.address) !== target || addressKey(chainKey, quote.address) === target || !addressFitsChain(chainKey, quote.address)) continue;
    const id = addressKey(chainKey, pair.pairAddress);
    if (seen.has(id)) continue;
    seen.add(id);
    const ratio = pair.priceUsd && pair.priceNative ? pair.priceUsd / pair.priceNative : 0;
    const quoteUsd = Number.isFinite(ratio) && ratio > 0 ? ratio : null;
    pools.push({
      poolAddress: pair.pairAddress,
      dex: pair.dexId ?? "unknown",
      chainKey,
      baseSymbol: base.symbol,
      baseAddress: address,
      baseDecimals: quoteAssetOf(config.quoteAssets, chainKey, address)?.decimals ?? null,
      quoteSymbol: quoteAssetOf(config.quoteAssets, chainKey, quote.address)?.symbol ?? quote.symbol,
      quoteAddress: quote.address,
      liquidityUsd: pair.liquidity.usd,
      priceUsd: forward ? pair.priceUsd : quoteUsd,
      quotePriceUsd: forward ? quoteUsd : pair.priceUsd,
    });
  }
  return buildPairMap(pools);
}

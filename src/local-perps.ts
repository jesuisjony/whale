import { z } from "zod";
import { fetchHyperliquidMid } from "./clients.js";
import type { AppConfig } from "./config.js";
import type { HyperliquidMarket, SwapIntent } from "./domain.js";
import { hyperOrder } from "./executor/hypercore-market.js";
import { fetchPerpPosition, type OrderAction, type PerpPosition } from "./hyperliquid.js";
import { fetchHyperMarket, type HyperMarket } from "./hyperliquid-markets.js";
import { HYPERLIQUID_MIN_ORDER_USD } from "./limits.js";
import { intentSchema } from "./schemas.js";
import { withTimeout } from "./timeout.js";
import { readVendorText, vendorResponse } from "./vendor-fetch.js";
import { whaleSignerEvmAddress } from "./whale-signer.js";

export const perpOrderSchema = z
  .object({
    idempotencyKey: z.string().min(1).max(200),
    coin: z.string().regex(/^[A-Za-z0-9]{1,20}$/),
    side: z.enum(["buy", "sell"]),
    notionalUsd: z.number().positive(),
    slippageBps: z.number().int().nonnegative(),
    reduceOnly: z.boolean().optional(),
    mode: z.enum(["dry_run", "paper", "live"]).default("dry_run"),
  })
  .strict();

export type PerpOrder = { kind: "perp" } & z.infer<typeof perpOrderSchema>;
export type LocalPerpOrder = Omit<PerpOrder, "mode"> & { mode: "dry_run" | "live" };

export const PAPER_PERP_REASON = "paper: a simulated fill at the Hyperliquid mark price adjusted by slippageBps. nothing was signed or sent";

export type PerpPaperFill = {
  coin: string;
  assetIndex: number;
  side: "buy" | "sell";
  reduceOnly: boolean;
  size: string;
  markPx: number;
  fillPx: string;
  notionalUsd: number;
  slippageBps: number;
};

export type PerpPaperResult =
  | { kind: "perp"; status: "paper_fill"; fill: PerpPaperFill; reason: string }
  | { kind: "perp"; status: "skipped"; reason: string };

export type PaperPerpDeps = {
  enabledChainKeys: ReadonlySet<string>;
  maxSlippageBps: number;
  hyperMarket: (coin: string) => Promise<HyperMarket | null>;
  markPrice: (midKey: string) => Promise<number | null>;
  perpPosition?: (coin: string) => Promise<PerpPosition | null>;
};

const meta = z.object({ universe: z.array(z.object({ name: z.string(), maxLeverage: z.number().int().positive(), isDelisted: z.boolean().optional() }).loose()) }).loose();

export async function perpMarket(url: string, coin: string, fetchImpl: typeof fetch = fetch): Promise<HyperliquidMarket | null> {
  const body = await withTimeout(1500, async (signal) => {
    const response = await vendorResponse(fetchImpl, `${url.replace(/\/$/, "")}/info`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "meta" }), signal });
    return response.ok ? meta.parse(JSON.parse(await readVendorText(response))) : null;
  });
  const assetIndex = body?.universe.findIndex((row) => row.name === coin && row.isDelisted !== true) ?? -1;
  const row = body?.universe[assetIndex];
  return row ? { coin, assetIndex, market: "perp", maxLeverage: row.maxLeverage } : null;
}

export function perpIntent(order: PerpOrder, market: HyperliquidMarket, now: number): SwapIntent {
  return intentSchema.parse({
    idempotencyKey: order.idempotencyKey,
    side: order.side,
    notionalUsd: order.notionalUsd,
    slippageBps: order.slippageBps,
    ...(order.reduceOnly !== undefined ? { reduceOnly: order.reduceOnly } : {}),
    token: { symbol: order.coin, address: order.coin, decimals: null, chain: { kind: "hypercore", market: "perp" }, chainKey: "hypercore", pairMap: { pools: [], top: null } },
    holdings: [],
    hyperliquid: market,
    receivedAtMs: now,
  });
}

export function paperPerpDeps(config: AppConfig, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): PaperPerpDeps {
  const account = config.hyperliquidAccount?.trim() || whaleSignerEvmAddress(env);
  return {
    enabledChainKeys: config.enabledChainKeys,
    maxSlippageBps: config.maxSlippageBps,
    hyperMarket: (coin) => fetchHyperMarket(config.hyperliquidUrl, { market: "perp", coin }, fetchImpl),
    markPrice: (midKey) => fetchHyperliquidMid(config.hyperliquidUrl, midKey, fetchImpl),
    ...(account ? { perpPosition: (coin) => fetchPerpPosition(config.hyperliquidUrl, account, coin, fetchImpl).catch(() => null) } : {}),
  };
}

export async function paperPerp(order: PerpOrder, deps: PaperPerpDeps): Promise<PerpPaperResult> {
  const skip = (reason: string): PerpPaperResult => ({ kind: "perp", status: "skipped", reason });
  if (!deps.enabledChainKeys.has("hypercore")) return skip("chain hypercore is disabled");
  if (!(order.slippageBps >= 0 && order.slippageBps <= deps.maxSlippageBps)) return skip(`slippage exceeds ${deps.maxSlippageBps} bps`);
  if (order.notionalUsd < HYPERLIQUID_MIN_ORDER_USD) return skip(`hyperliquid perp orders need at least ${HYPERLIQUID_MIN_ORDER_USD} USD notional`);
  let market: HyperMarket | null;
  try {
    market = await deps.hyperMarket(order.coin);
  } catch {
    return skip("hyperliquid market unverifiable");
  }
  if (!market) return skip(`${order.coin} is not a listed Hyperliquid perp`);
  const [mark, position] = await Promise.all([
    deps.markPrice(market.midKey).catch(() => null),
    order.reduceOnly ? (deps.perpPosition?.(market.coin).catch(() => null) ?? null) : null,
  ]);
  if (mark === null) return skip("hyperliquid mark price unverifiable");
  let built: OrderAction;
  try {
    built = hyperOrder(
      perpIntent(order, { coin: market.coin, assetIndex: market.assetIndex, market: "perp", maxLeverage: market.maxLeverage }, 0),
      market,
      mark,
      position,
    );
  } catch (error) {
    return skip(error instanceof Error ? error.message : "hyperliquid order sizing failed");
  }
  const { s, p, r } = built.orders[0]!;
  return {
    kind: "perp",
    status: "paper_fill",
    fill: {
      coin: market.coin,
      assetIndex: market.assetIndex,
      side: order.side,
      reduceOnly: r,
      size: s,
      markPx: mark,
      fillPx: p,
      notionalUsd: Number((Number(s) * Number(p)).toFixed(8)),
      slippageBps: order.slippageBps,
    },
    reason: PAPER_PERP_REASON,
  };
}

import { z } from "zod";
import { fetchHyperliquidMid } from "./clients.js";
import type { AppConfig } from "./config.js";
import type { HyperliquidMarket, SwapIntent } from "./domain.js";
import { hyperOrder } from "./executor/hypercore-market.js";
import { fetchPerpPosition, type OrderAction, type PerpPosition } from "./hyperliquid.js";
import { fetchHyperMarket, type HyperMarket } from "./hyperliquid-markets.js";
import { HYPERLIQUID_MIN_ORDER_USD } from "./limits.js";
import { intentSchema, perpOptionFields } from "./schemas.js";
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
    ...perpOptionFields,
    mode: z.enum(["dry_run", "paper", "live"]).default("dry_run"),
  })
  .strict();

export type PerpOrder = { kind: "perp" } & z.infer<typeof perpOrderSchema>;
export type LocalPerpOrder = Omit<PerpOrder, "mode"> & { mode: "dry_run" | "live" };

export const perpCancelSchema = z
  .object({
    idempotencyKey: z.string().min(1).max(200),
    coin: z.string().regex(/^[A-Za-z0-9]{1,20}$/),
    oid: z.number().int().positive(),
    mode: z.enum(["dry_run", "paper", "live"]).default("dry_run"),
  })
  .strict();

export type PerpCancel = { kind: "perp_cancel" } & z.infer<typeof perpCancelSchema>;
export type LocalPerpCancel = Omit<PerpCancel, "mode"> & { mode: "dry_run" | "live" };

export const PERP_TOOL = {
  name: "perp",
  description:
    "Trade a Hyperliquid perp sized from notionalUsd (in USD, not smallest units). By default it places an immediate-or-cancel (Ioc) limit order at the mark price; pass tif Gtc with a positive limitPx to place a resting GTC limit order. Pass takeProfitPx and/or stopLossPx to attach reduce-only TP/SL trigger orders to an entry order (grouping normalTpsl), or combine them with reduceOnly true to place standalone reduce-only TP/SL trigger orders on an open opposing position (grouping positionTpsl). triggerMarket defaults to true (market trigger). coin is the perp's name in Hyperliquid's meta, such as ETH. side buy opens or grows a long, or reduces a short. side sell opens or grows a short, or reduces a long. By default (reduceOnly unset or false), the order is not reduce-only, so a sell larger than the long closes it and opens a short with the rest, and a buy larger than the short flips it long the same way. With reduceOnly true, Whale reads the open position on the opposing side (long for a sell, short for a buy), caps the order size to that open position size, passes r true to Hyperliquid, and refuses if there is no open position on the opposing side. Hyperliquid refuses an order under 10 USD, so Whale refuses a notionalUsd under 10 before it signs, in dry_run and paper too, and refuses every perp order while MAX_USD_PER_TRADE is under 10. It also refuses an order whose size, rounded down to the coin's lot size, is worth under 10 USD at the mark or at its slippage-capped limit (except when reduceOnly caps to the full remaining position). As guidance, not a guarantee, use a notionalUsd of 11 or more under a MAX_USD_PER_TRADE of 11 or more, and more for a coin with a coarse lot size such as BTC. mode paper needs no whale-signer: it simulates a fill at mark price adjusted by slippageBps (or limitPx for Gtc) with the same lot rounding, trigger validation, and 10 USD minimum checks, checks no caps, keeps no ledger or PnL, and signs and sends nothing, even with WHALE_BROADCAST on. The default dry_run and mode live need whale-signer (WHALE_SIGNER_KEYSTORE). The order trades on the account that whale-signer's key signs for. Whale reads the position in coin of HYPERLIQUID_ACCOUNT_ADDRESS, or of whale-signer's EVM address. When that address is another account, it first checks the key is an approved agent of it and refuses with hyperliquid agent is not approved otherwise. With no position it sets 1x isolated leverage before the order. With a position open, the order runs at that position's margin mode and leverage, cross included. When the position cannot be read, the order is skipped. The default dry_run signs nothing. In mode live, caps (MAX_USD_PER_TRADE, DAILY_USD_CAP, MAX_PERP_LEVERAGE, and HYPERCORE_SELL_LIMITS) are optional and unlimited when unset; when set, Whale checks its caps and signing policy (including hypercore:perp:<asset>:sold in HYPERCORE_SELL_LIMITS when set), and whale-signer's refusal is final. With WHALE_BROADCAST off the signed actions are reported and not sent.",
  inputSchema: z.toJSONSchema(perpOrderSchema, { io: "input" }),
} as const;

export const PERP_CANCEL_TOOL = {
  name: "perp_cancel",
  description:
    "Cancel an open Hyperliquid perp order by coin and order id (oid). Cancelling frees funds and carries zero spend charge. mode paper needs no whale-signer: it verifies the coin is listed on Hyperliquid, keeps no ledger or PnL, and signs and sends nothing, even with WHALE_BROADCAST on. The default dry_run and mode live need whale-signer (WHALE_SIGNER_KEYSTORE). dry_run signs nothing. With WHALE_BROADCAST off, mode live signs the cancel action and does not send it.",
  inputSchema: z.toJSONSchema(perpCancelSchema, { io: "input" }),
} as const;

export const PAPER_PERP_REASON = "paper: a simulated fill at the Hyperliquid mark price adjusted by slippageBps. nothing was signed or sent";
export const PAPER_PERP_CANCEL_REASON = "paper: a simulated cancel. nothing was signed or sent";

export type PerpPaperTrigger = {
  tpsl: "tp" | "sl";
  triggerPx: string;
  limitPx: string;
  isMarket: boolean;
  size: string;
  side: "buy" | "sell";
  reduceOnly: boolean;
};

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
  tif?: "Ioc" | "Gtc";
  grouping?: "na" | "normalTpsl" | "positionTpsl";
  triggers?: PerpPaperTrigger[];
};

export type PerpPaperResult =
  | { kind: "perp"; status: "paper_fill"; fill: PerpPaperFill; reason: string }
  | { kind: "perp"; status: "skipped"; reason: string };

export type PerpPaperCancelResult =
  | { kind: "perp_cancel"; status: "paper_cancel"; cancel: { coin: string; assetIndex: number; oid: number }; reason: string }
  | { kind: "perp_cancel"; status: "skipped"; reason: string };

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
    ...(order.tif !== undefined ? { tif: order.tif } : {}),
    ...(order.limitPx !== undefined ? { limitPx: order.limitPx } : {}),
    ...(order.takeProfitPx !== undefined ? { takeProfitPx: order.takeProfitPx } : {}),
    ...(order.stopLossPx !== undefined ? { stopLossPx: order.stopLossPx } : {}),
    ...(order.triggerMarket !== undefined ? { triggerMarket: order.triggerMarket } : {}),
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
  const first = built.orders[0]!;
  const triggers: PerpPaperTrigger[] = built.orders.flatMap((item) =>
    "trigger" in item.t
      ? [
          {
            tpsl: item.t.trigger.tpsl,
            triggerPx: item.t.trigger.triggerPx,
            limitPx: item.p,
            isMarket: item.t.trigger.isMarket,
            size: item.s,
            side: item.b ? "buy" : "sell",
            reduceOnly: item.r,
          },
        ]
      : [],
  );
  const tif = "limit" in first.t && first.t.limit.tif === "Gtc" ? ("Gtc" as const) : undefined;
  return {
    kind: "perp",
    status: "paper_fill",
    fill: {
      coin: market.coin,
      assetIndex: market.assetIndex,
      side: order.side,
      reduceOnly: first.r,
      size: first.s,
      markPx: mark,
      fillPx: first.p,
      notionalUsd: Number((Number(first.s) * Number(first.p)).toFixed(8)),
      slippageBps: order.slippageBps,
      ...(tif ? { tif } : {}),
      ...(built.grouping !== "na" ? { grouping: built.grouping } : {}),
      ...(triggers.length > 0 ? { triggers } : {}),
    },
    reason: PAPER_PERP_REASON,
  };
}

export async function paperPerpCancel(cancel: PerpCancel, deps: Pick<PaperPerpDeps, "enabledChainKeys" | "hyperMarket">): Promise<PerpPaperCancelResult> {
  const skip = (reason: string): PerpPaperCancelResult => ({ kind: "perp_cancel", status: "skipped", reason });
  if (!deps.enabledChainKeys.has("hypercore")) return skip("chain hypercore is disabled");
  let market: HyperMarket | null;
  try {
    market = await deps.hyperMarket(cancel.coin);
  } catch {
    return skip("hyperliquid market unverifiable");
  }
  if (!market) return skip(`${cancel.coin} is not a listed Hyperliquid perp`);
  return {
    kind: "perp_cancel",
    status: "paper_cancel",
    cancel: { coin: market.coin, assetIndex: market.assetIndex, oid: cancel.oid },
    reason: PAPER_PERP_CANCEL_REASON,
  };
}

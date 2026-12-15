import type { OrderAction } from "../hyperliquid.js";
import { assertHyperliquidSigning, hypercoreSellKey, type HypercoreLimits } from "../signing-policy/hypercore.js";

export interface PreviewGrant {
  state: "active" | "suspended" | "revoked";
  tenant: string;
  revision: string;
  expiresAt: number;
  asset: number;
  limits: HypercoreLimits;
}

export function previewHostedOrder(
  request: { mode: string; revision: string; order: OrderAction },
  context: { enabled?: boolean; tenant: string; now: number; grant: PreviewGrant },
) {
  const { grant } = context;
  if (context.enabled !== true || request.mode !== "dry_run") throw new Error("preview disabled");
  if (!context.tenant || grant.tenant !== context.tenant || grant.state !== "active" ||
      !grant.revision || request.revision !== grant.revision || !Number.isFinite(context.now) ||
      !Number.isFinite(grant.expiresAt) || grant.expiresAt <= context.now) throw new Error("invalid grant");
  const { limits } = grant;
  if (!Number.isFinite(limits.maxLeverage) || !Number.isFinite(limits.maxOrderUsd) ||
      typeof limits.sellLimits[hypercoreSellKey(grant.asset)] !== "bigint") throw new Error("incomplete policy");
  if (request.order.type !== "order" || request.order.orders.some(row => row.a !== grant.asset)) {
    throw new Error("unsupported market");
  }
  try {
    assertHyperliquidSigning(request.order, limits);
  } catch {
    throw new Error("order refused by policy");
  }
  return { mode: "dry_run", status: "policy_checked", signed: false, submitted: false } as const;
}

import { readFileSync } from "node:fs";
import { previewHostedOrder } from "./hosted-perp-preview.js";
import { assertHyperliquidSigning, hypercoreSellKey } from "./hypercore.js";

try {
  if (!process.permission || process.permission.has("child") || process.permission.has("fs.write")) {
    throw new Error("restricted process required");
  }
  const { request, tenant, revision, expiresAt, asset, maxOrderUsd, maxLeverage, sell } =
    JSON.parse(readFileSync(0, "utf8"));
  const key = hypercoreSellKey(asset);
  if (typeof tenant !== "string" || !tenant.trim() || typeof revision !== "string" || !revision.trim() ||
      !Number.isSafeInteger(asset) || asset < 0 || !key.startsWith("hypercore:perp:") ||
      !Number.isSafeInteger(maxLeverage) || maxLeverage <= 0 ||
      !Number.isFinite(maxOrderUsd) || maxOrderUsd <= 0 || BigInt(sell) <= 0n) throw new Error("invalid scope");
  const limits = { maxOrderUsd, maxLeverage, sellLimits: { [key]: BigInt(sell) } };
  const leverage = { type: "updateLeverage", asset, isCross: false, leverage: request.leverage };
  assertHyperliquidSigning(leverage, limits);
  const receipt = previewHostedOrder(request, {
    enabled: true, tenant, now: Date.now(),
    grant: { tenant, state: "active", revision, expiresAt, asset, limits },
  });
  process.stdout.write(receipt.status);
} catch {
  process.exitCode = 1;
}

import type { HyperliquidAction } from "../hyperliquid.js";

const FORBIDDEN = new Set([
  "withdraw3",
  "usdSend",
  "spotSend",
  "sendAsset",
  "agentSendAsset",
  "usdClassTransfer",
  "vaultTransfer",
  "approveAgent",
]);

export function assertTradableAction(action: { type: string }): asserts action is HyperliquidAction {
  if (FORBIDDEN.has(action.type)) {
    throw new Error(`refusing hyperliquid action ${action.type}`);
  }
  if (action.type !== "order" && action.type !== "cancel" && action.type !== "updateLeverage") {
    throw new Error(`unsupported hyperliquid action ${action.type}`);
  }
}

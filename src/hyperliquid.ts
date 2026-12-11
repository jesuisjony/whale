import { encode } from "@msgpack/msgpack";
import { z } from "zod";
import { withTimeout } from "./timeout.js";
import { keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { Secret } from "./redact.js";
import { readVendorText, vendorResponse } from "./vendor-fetch.js";

export type OrderTif = "Ioc" | "Gtc" | "Alo";
export type TriggerTpsl = "tp" | "sl";
export type OrderGrouping = "na" | "normalTpsl" | "positionTpsl";

export type OrderTypeWire =
  | { limit: { tif: OrderTif } }
  | { trigger: { isMarket: boolean; triggerPx: string; tpsl: TriggerTpsl } };

export type OrderWire = {
  a: number;
  b: boolean;
  p: string;
  s: string;
  r: boolean;
  t: OrderTypeWire;
};

export type OrderAction = {
  type: "order";
  orders: OrderWire[];
  grouping: OrderGrouping;
};

export type CancelAction = {
  type: "cancel";
  cancels: Array<{ a: number; o: number }>;
};

export type LeverageAction = {
  type: "updateLeverage";
  asset: number;
  isCross: boolean;
  leverage: number;
};

export type HyperliquidAction = OrderAction | CancelAction | LeverageAction;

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

export function floatToWire(value: number): string {
  const rounded = value.toFixed(8);
  if (Math.abs(Number(rounded) - value) >= 1e-12) {
    throw new Error("floatToWire rounding");
  }
  const trimmed = rounded.replace(/\.?0+$/, "");
  return trimmed === "-0" || trimmed === "" ? "0" : trimmed;
}

export function buildOrder(input: {
  asset: number;
  isBuy: boolean;
  limitPx: number;
  size: number;
  reduceOnly?: boolean;
  tif?: "Ioc" | "Gtc";
}): OrderAction & { orders: [OrderWire & { t: { limit: { tif: "Ioc" | "Gtc" } } }]; grouping: "na" } {
  return {
    type: "order",
    orders: [
      {
        a: input.asset,
        b: input.isBuy,
        p: floatToWire(input.limitPx),
        s: floatToWire(input.size),
        r: input.reduceOnly ?? false,
        t: { limit: { tif: input.tif ?? "Ioc" } },
      },
    ],
    grouping: "na",
  };
}

export function buildTriggerOrder(input: {
  asset: number;
  isBuy: boolean;
  limitPx: number;
  triggerPx: number;
  size: number;
  tpsl: TriggerTpsl;
  isMarket?: boolean;
}): OrderWire {
  return {
    a: input.asset,
    b: input.isBuy,
    p: floatToWire(input.limitPx),
    s: floatToWire(input.size),
    r: true,
    t: {
      trigger: {
        isMarket: input.isMarket ?? true,
        triggerPx: floatToWire(input.triggerPx),
        tpsl: input.tpsl,
      },
    },
  };
}

export function buildCancel(asset: number, oid: number): CancelAction {
  if (!Number.isSafeInteger(asset) || asset < 0) throw new Error("cancel asset is not a non-negative integer");
  if (!Number.isSafeInteger(oid) || oid < 0) throw new Error("cancel order id is not a non-negative integer");
  return { type: "cancel", cancels: [{ a: asset, o: oid }] };
}

export function buildLeverage(asset: number, leverage: number): LeverageAction {
  if (!Number.isInteger(leverage) || leverage < 1) throw new Error("leverage must be an integer >= 1");
  return { type: "updateLeverage", asset, isCross: false, leverage };
}

export type PerpPosition = { side: "flat" } | { side: "long" | "short"; size: number; margin: "isolated" | "cross"; leverage: number };

export function tradeActions(market: { market: "perp" | "spot"; coin: string; assetIndex: number; maxLeverage: number }, order: OrderAction, leverage: number | undefined, position: PerpPosition | null): HyperliquidAction[] {
  if (market.market === "spot") return [order];
  if (leverage !== undefined && leverage > market.maxLeverage) throw new Error(`leverage ${leverage} exceeds the ${market.maxLeverage}x maxLeverage of ${market.coin}`);
  if (position === null) throw new Error("hyperliquid position unreadable");
  const isBuy = order.orders[0]?.b === true;
  if (order.orders[0]?.r === true) {
    const opposing = isBuy ? "short" : "long";
    if (position.side !== opposing) throw new Error(`no open ${market.coin} ${opposing} position to reduce`);
    return [order];
  }
  if (position.side === "flat") return [buildLeverage(market.assetIndex, isBuy ? (leverage ?? 1) : 1), order];
  if (!isBuy || position.side === "short" || leverage === undefined) return [order];
  if (position.margin === "cross") throw new Error(`leverage cannot be set on the open cross ${market.coin} long`);
  return [buildLeverage(market.assetIndex, leverage), order];
}

export function cappedLimitPx(mark: number, isBuy: boolean, capBps: number): number {
  if (!(mark > 0)) throw new Error("mark price missing");
  if (!Number.isInteger(capBps) || capBps < 0) throw new Error("slippage cap is negative");
  const factor = capBps / 10_000;
  const raw = isBuy ? mark * (1 + factor) : mark * (1 - factor);
  if (!(raw > 0)) throw new Error("capped limit is not positive");
  return Number(raw.toFixed(8));
}

export async function assertApprovedAgent(url: string, master: string, agent: string, fetchImpl: typeof fetch, nowMs = Date.now()): Promise<void> {
  const body: unknown = await withTimeout(5000, async (signal) => {
    const response = await vendorResponse(fetchImpl, `${url.replace(/\/$/, "")}/info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "extraAgents", user: master }),
      signal,
    });
    if (!response.ok) throw new Error("hyperliquid agent check failed");
    return readHyperliquidJson(response);
  });
  if (!Array.isArray(body)) throw new Error("hyperliquid agent is not approved");
  const agents = body.flatMap((row) => {
    if (typeof row !== "object" || row === null || typeof (row as { address?: unknown }).address !== "string") return [];
    const validUntil = (row as { validUntil?: unknown }).validUntil;
    return [{ address: (row as { address: string }).address, validUntil: typeof validUntil === "number" ? validUntil : null }];
  });
  if (!agentIsApproved(agents, agent, nowMs)) throw new Error("hyperliquid agent is not approved");
}

export function agentIsApproved(agents: readonly { address?: string; validUntil?: number | null }[], address: string, nowMs = Date.now()): boolean {
  const target = address.toLowerCase();
  return agents.some((agent) => {
    if (typeof agent.address !== "string" || agent.address.toLowerCase() !== target) return false;
    if (agent.validUntil == null) return true;
    return agent.validUntil > nowMs;
  });
}

function addressToBytes(address: string): Uint8Array {
  const hex = address.startsWith("0x") ? address.slice(2) : address;
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

export function actionHash(action: HyperliquidAction, vaultAddress: string | null, nonce: number, expiresAfter: number | null): Hex {
  assertTradableAction(action);
  const packed = encode(action);
  const nonceBytes = Buffer.alloc(8);
  nonceBytes.writeBigUInt64BE(BigInt(nonce));
  const parts: Uint8Array[] = [packed, nonceBytes];
  if (vaultAddress === null) parts.push(Uint8Array.of(0));
  else parts.push(Uint8Array.of(1), addressToBytes(vaultAddress));
  if (expiresAfter !== null) {
    const expiry = Buffer.alloc(8);
    expiry.writeBigUInt64BE(BigInt(expiresAfter));
    parts.push(Uint8Array.of(0), expiry);
  }
  const data = Buffer.concat(parts.map((part) => Buffer.from(part)));
  return keccak256(data);
}

export type HyperliquidSignature = { r: Hex; s: Hex; v: number };

function splitSignature(signature: Hex): HyperliquidSignature {
  return {
    r: `0x${signature.slice(2, 66)}` as Hex,
    s: `0x${signature.slice(66, 130)}` as Hex,
    v: Number.parseInt(signature.slice(130, 132), 16),
  };
}

export function isHyperliquidMainnet(url: string): boolean {
  return !url.includes("testnet");
}

export async function signL1Action(privateKey: Secret, action: HyperliquidAction, nonce: number, isMainnet: boolean): Promise<HyperliquidSignature> {
  assertTradableAction(action);
  const account = privateKeyToAccount(privateKey.reveal() as `0x${string}`);
  return splitSignature(await account.signTypedData(agentTypedData(action, nonce, isMainnet)));
}

export function agentTypedData(action: HyperliquidAction, nonce: number, isMainnet: boolean) {
  return {
    domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" as Hex },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent" as const,
    message: { source: isMainnet ? "a" : "b", connectionId: actionHash(action, null, nonce, null) },
  };
}

export type WithdrawAction = {
  type: "withdraw3";
  hyperliquidChain: "Mainnet" | "Testnet";
  signatureChainId: "0x66eee";
  destination: string;
  amount: string;
  time: number;
};

export function buildWithdraw(input: { destination: string; amountUsd: number; time: number; isMainnet: boolean }): WithdrawAction {
  if (!/^0x[0-9a-fA-F]{40}$/.test(input.destination)) throw new Error("hypercore: withdraw destination is not an evm address");
  let amount = "";
  try {
    if (input.amountUsd > 0) amount = floatToWire(input.amountUsd);
  } catch {
    amount = "";
  }
  if (!/^\d+(\.\d{1,6})?$/.test(amount)) throw new Error("hypercore: withdraw amount must be positive with at most 6 decimals");
  if (!Number.isSafeInteger(input.time) || input.time <= 0) throw new Error("hypercore: withdraw time is not a millisecond timestamp");
  return {
    type: "withdraw3",
    hyperliquidChain: input.isMainnet ? "Mainnet" : "Testnet",
    signatureChainId: "0x66eee",
    destination: input.destination.toLowerCase(),
    amount,
    time: input.time,
  };
}

export function withdrawTypedData(action: WithdrawAction) {
  return {
    domain: {
      name: "HyperliquidSignTransaction",
      version: "1",
      chainId: Number.parseInt(action.signatureChainId, 16),
      verifyingContract: "0x0000000000000000000000000000000000000000" as Hex,
    },
    types: {
      "HyperliquidTransaction:Withdraw": [
        { name: "hyperliquidChain", type: "string" },
        { name: "destination", type: "string" },
        { name: "amount", type: "string" },
        { name: "time", type: "uint64" },
      ],
    },
    primaryType: "HyperliquidTransaction:Withdraw" as const,
    message: { hyperliquidChain: action.hyperliquidChain, destination: action.destination, amount: action.amount, time: BigInt(action.time) },
  };
}

export async function signWithdraw(privateKey: Secret, action: WithdrawAction): Promise<HyperliquidSignature> {
  const raw = privateKey.reveal();
  const account = privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex);
  return splitSignature(await account.signTypedData(withdrawTypedData(action)));
}

export function orderSize(notionalUsd: number, markPx: number, szDecimals: number): number {
  if (!(markPx > 0)) throw new Error("mark price missing");
  if (!Number.isInteger(szDecimals) || szDecimals < 0) throw new Error("hyperliquid szDecimals missing");
  const factor = 10 ** szDecimals;
  const size = Math.floor(Number(((notionalUsd / markPx) * factor).toPrecision(12))) / factor;
  if (!(size > 0)) throw new Error("hyperliquid order size rounds to zero");
  return Number(size.toFixed(szDecimals));
}

export function capReduceOnlySize(requestedSize: number, positionSize: number, szDecimals: number): { size: number; closesPosition: boolean } {
  if (!Number.isInteger(szDecimals) || szDecimals < 0) throw new Error("hyperliquid szDecimals missing");
  const factor = 10 ** szDecimals;
  const flooredPosition = Math.floor(Number((positionSize * factor).toPrecision(12))) / factor;
  const capped = Math.min(requestedSize, flooredPosition);
  if (!(capped > 0)) throw new Error("hyperliquid order size rounds to zero");
  const size = Number(capped.toFixed(szDecimals));
  return { size, closesPosition: size >= flooredPosition };
}

export function wirePrice(px: number, szDecimals: number, market: "perp" | "spot", isBuy: boolean): number {
  if (!(px > 0)) throw new Error("limit price is not positive");
  if (Number.isInteger(px)) return px;
  const maxDecimals = Math.max(0, (market === "spot" ? 8 : 6) - szDecimals);
  const sigDecimals = 5 - (Math.floor(Math.log10(px)) + 1);
  const decimals = Math.max(0, Math.min(maxDecimals, sigDecimals));
  const factor = 10 ** decimals;
  const scaled = Number((px * factor).toPrecision(12));
  const rounded = (isBuy ? Math.floor(scaled) : Math.ceil(scaled)) / factor;
  if (!(rounded > 0)) throw new Error("limit price rounds to zero");
  return Number(rounded.toFixed(decimals));
}

let lastNonce = 0;

export function nextHyperliquidNonce(now = Date.now()): number {
  lastNonce = Math.max(now, lastNonce + 1);
  return lastNonce;
}

const clearinghouseSchema = z.object({
  assetPositions: z.array(
    z.object({
      position: z.object({
        coin: z.string(),
        szi: z.string().regex(/^-?\d+(\.\d+)?$/),
        leverage: z.object({ type: z.enum(["isolated", "cross"]), value: z.number().int().positive() }),
      }),
    }),
  ),
});

export async function fetchPerpPosition(url: string, user: string, coin: string, fetchImpl: typeof fetch = fetch): Promise<PerpPosition> {
  const body: unknown = await withTimeout(5000, async (signal) => {
    const response = await vendorResponse(fetchImpl, `${url.replace(/\/$/, "")}/info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "clearinghouseState", user }),
      signal,
    });
    if (!response.ok) throw new Error("hyperliquid clearinghouseState failed");
    return readHyperliquidJson(response);
  });
  const row = clearinghouseSchema.parse(body).assetPositions.find((item) => item.position.coin === coin)?.position;
  const size = row === undefined ? 0 : Number(row.szi);
  if (row === undefined || size === 0) return { side: "flat" };
  return { side: size > 0 ? "long" : "short", size: Math.abs(size), margin: row.leverage.type, leverage: row.leverage.value };
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const LITERAL_REJECTIONS = [
  "Price must be divisible by tick size",
  "Order must have minimum value of $10",
  "Insufficient margin to place order",
  "Reduce only order would increase position",
  "Order could not immediately match against any resting orders",
  "Invalid TP/SL price",
  "No liquidity available for market order",
  "Order would increase open interest while open interest is capped",
  "Order rejected due to price more aggressive than oracle while at open interest cap",
  "Order would increase open interest too quickly",
  "Order has insufficient spot balance to trade",
  "Insufficient spot balance",
  "Order price too far from oracle",
  "Order would cause position to exceed margin tier limit at current leverage",
  "Order was never placed, already canceled, or filled",
  "Order has invalid size",
  "Order has zero size",
  "Order price cannot be more than 80% away from the reference price",
  "Insufficient balance for withdrawal",
  "Invalid leverage value",
  "Cross margin is not allowed for this asset",
  "Cannot switch leverage type with open position",
  "Cross position does not have sufficient margin available to decrease leverage. To decrease leverage, deposit more collateral",
  "Isolated position does not have sufficient margin available to decrease leverage. To decrease leverage, add margin to the position",
].map(literal);

const REJECTION_FORMS = [
  ...LITERAL_REJECTIONS,
  "Order must have minimum value of 10 [A-Z0-9]{1,12}",
  "Post only order would have immediately matched, bbo was [0-9.@]{1,40}",
  "Max leverage at current position size is \\d{1,4}x\\. To increase leverage, reduce position size",
  "User or API Wallet 0x[0-9a-fA-F]{40} does not exist",
  "Must deposit before performing actions\\. User: 0x[0-9a-fA-F]{40}",
  "Too many cumulative requests sent \\(\\d{1,12} > \\d{1,12}\\) for cumulative volume traded \\$\\d{1,15}(\\.\\d{1,8})?\\. Place taker orders to free up 1 request per USDC traded",
].map((form) => new RegExp(`^${form}\\.?( asset=\\d{1,7})?$`));

export const UNKNOWN_REJECTION = "reason not in a known Hyperliquid format";

export function hyperliquidReason(text: unknown): string {
  return typeof text === "string" && REJECTION_FORMS.some((form) => form.test(text)) ? text : UNKNOWN_REJECTION;
}

export async function readHyperliquidJson(response: Response): Promise<unknown> {
  const text = await readVendorText(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("hyperliquid returned a body that is not json");
  }
}

export type ExchangeOutcome =
  | { status: "err"; error: string }
  | { status: "ok"; statuses: Array<{ filled?: { totalSz: string; avgPx: string }; error?: string; resting?: { oid?: number }; success?: true }> };

export function readExchangeResponse(body: unknown): ExchangeOutcome {
  if (typeof body !== "object" || body === null) return { status: "err", error: "hyperliquid response is not an object" };
  const row = body as { status?: unknown; response?: unknown };
  if (row.status !== "ok") return { status: "err", error: hyperliquidReason(row.response) };
  const data = (row.response as { data?: { statuses?: unknown } } | undefined)?.data;
  const raw = Array.isArray(data?.statuses) ? data.statuses : [];
  const statuses = raw.map((item: unknown) => {
    if (item === "success") return { success: true as const };
    if (typeof item !== "object" || item === null) return { error: "unknown order status" };
    const entry = item as { filled?: { totalSz?: unknown; avgPx?: unknown }; error?: unknown; resting?: { oid?: unknown } };
    if (entry.error !== undefined) return { error: hyperliquidReason(entry.error) };
    if (entry.filled && typeof entry.filled.totalSz === "string" && typeof entry.filled.avgPx === "string") {
      return { filled: { totalSz: entry.filled.totalSz, avgPx: entry.filled.avgPx } };
    }
    if (entry.resting !== undefined) {
      const oid = typeof entry.resting?.oid === "number" ? entry.resting.oid : undefined;
      return { resting: oid !== undefined ? { oid } : {} };
    }
    return { error: "unknown order status" };
  });
  return { status: "ok", statuses };
}

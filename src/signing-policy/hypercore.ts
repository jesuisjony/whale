import { assertTradableAction } from "./tradable-action.js";
import type { HyperliquidAction, WithdrawAction } from "../hyperliquid.js";

const SPOT_ASSETS = 10_000;
const BUILDER_ASSETS = 100_000;
const WITHDRAW_FIELDS = ["type", "hyperliquidChain", "signatureChainId", "destination", "amount", "time"];

export type HypercoreLimits = { maxLeverage: number | null; maxOrderUsd: number | null; sellLimits: Readonly<Record<string, bigint>> };
export type HypercoreWithdrawPolicy = { owner: string; withdrawAllowlist: readonly string[]; maxWithdrawUsd: number | null; isMainnet: boolean };

export function hypercoreSellKey(asset: number): string {
  return `hypercore:${asset < SPOT_ASSETS ? "perp" : "spot"}:${asset}:sold`;
}

function refuse(reason: string): never {
  throw new Error(`hypercore: ${reason}`);
}

function exactly(value: unknown, fields: readonly string[], what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) refuse(`${what} is not an object`);
  const actual = Object.keys(value).sort().join(",");
  if (actual !== [...fields].sort().join(",")) refuse(`${what} has fields the signer does not decode`);
  return value as Record<string, unknown>;
}

function wireNumber(value: unknown, what: string): number {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)(\.\d*[1-9])?$/.test(value)) refuse(`${what} is not a plain decimal`);
  return Number(value);
}

function sizeUnits(size: string): bigint {
  const [whole = "", fraction = ""] = size.split(".");
  if (fraction.length > 8) refuse("order size has more than 8 decimals");
  return BigInt(whole + fraction.padEnd(8, "0"));
}

type DecodedOrder = {
  asset: number;
  buy: boolean;
  reduceOnly: boolean;
  notional: number;
  sellKey: string | null;
  sellUnits: bigint;
  kind: "limit" | "trigger";
  tpsl: "tp" | "sl" | null;
};

function decodeOrder(order: unknown): DecodedOrder {
  const row = exactly(order, ["a", "b", "p", "s", "r", "t"], "order");
  if (!Number.isSafeInteger(row.a) || (row.a as number) < 0) refuse("order asset is not an index");
  if ((row.a as number) >= BUILDER_ASSETS) refuse("builder-deployed perps are not signed");
  if (typeof row.b !== "boolean" || typeof row.r !== "boolean") refuse("order side or reduce-only is not a boolean");
  if (typeof row.t !== "object" || row.t === null || Array.isArray(row.t)) refuse("order type is not an object");
  const typeKeys = Object.keys(row.t);
  let kind: "limit" | "trigger";
  let tpsl: "tp" | "sl" | null = null;
  if (typeKeys.length === 1 && typeKeys[0] === "limit") {
    const limit = exactly((row.t as Record<string, unknown>).limit, ["tif"], "order");
    if (limit.tif !== "Ioc" && limit.tif !== "Gtc") refuse("only immediate-or-cancel or good-til-canceled limit orders are signed");
    kind = "limit";
  } else if (typeKeys.length === 1 && typeKeys[0] === "trigger") {
    const trigger = exactly((row.t as Record<string, unknown>).trigger, ["isMarket", "triggerPx", "tpsl"], "trigger order");
    if (typeof trigger.isMarket !== "boolean") refuse("trigger isMarket is not a boolean");
    const triggerPx = wireNumber(trigger.triggerPx, "trigger price");
    if (((trigger.triggerPx as string).split(".")[1]?.length ?? 0) > 8) refuse("trigger price has more than 8 decimals");
    if (!(triggerPx > 0)) refuse("trigger price must be positive");
    if (trigger.tpsl !== "tp" && trigger.tpsl !== "sl") refuse("trigger tpsl must be tp or sl");
    if (!row.r) refuse("trigger orders must be reduce-only");
    if ((row.a as number) >= SPOT_ASSETS) refuse("trigger orders apply only to perps");
    kind = "trigger";
    tpsl = trigger.tpsl;
  } else {
    refuse("order has fields the signer does not decode");
  }
  const price = wireNumber(row.p, "order price");
  const size = wireNumber(row.s, "order size");
  const notional = price * size;
  const sellKey = row.b ? null : hypercoreSellKey(row.a as number);
  const sellUnits = row.b ? 0n : sizeUnits(row.s as string);
  return { asset: row.a as number, buy: row.b, reduceOnly: row.r, notional, sellKey, sellUnits, kind, tpsl };
}

function validateGrouping(grouping: "na" | "normalTpsl" | "positionTpsl", orders: readonly DecodedOrder[]): void {
  if (grouping === "na") return;
  if (grouping === "normalTpsl") {
    if (orders.length < 2 || orders.length > 3) refuse("normalTpsl must hold an entry order and 1 or 2 trigger orders");
    const entry = orders[0]!;
    if (entry.kind !== "limit" || entry.reduceOnly) refuse("normalTpsl first order must be a non-reduce-only limit order");
    const seen = new Set<"tp" | "sl">();
    for (const child of orders.slice(1)) {
      if (child.kind !== "trigger" || child.tpsl === null) refuse("normalTpsl child order must be a trigger");
      if (child.asset !== entry.asset) refuse("trigger asset must match entry asset");
      if (child.buy === entry.buy) refuse("trigger side must oppose entry side");
      if (seen.has(child.tpsl)) refuse("duplicate trigger tpsl in normalTpsl");
      seen.add(child.tpsl);
    }
    return;
  }
  if (orders.length > 2) refuse("positionTpsl must hold 1 or 2 trigger orders");
  const first = orders[0]!;
  const seen = new Set<"tp" | "sl">();
  for (const item of orders) {
    if (item.kind !== "trigger" || item.tpsl === null) refuse("positionTpsl orders must be triggers");
    if (item.asset !== first.asset) refuse("positionTpsl orders must share an asset");
    if (item.buy !== first.buy) refuse("positionTpsl orders must share a side");
    if (seen.has(item.tpsl)) refuse("duplicate trigger tpsl in positionTpsl");
    seen.add(item.tpsl);
  }
}

export function assertHyperliquidSigning(action: { type: string }, limits: HypercoreLimits): asserts action is HyperliquidAction {
  try {
    assertTradableAction(action);
  } catch (error) {
    refuse(error instanceof Error ? error.message : String(error));
  }
  if (action.type === "order") {
    const row = exactly(action, ["type", "orders", "grouping"], "order action");
    if (row.grouping !== "na" && row.grouping !== "normalTpsl" && row.grouping !== "positionTpsl") {
      refuse("order grouping must be na, normalTpsl or positionTpsl");
    }
    if (!Array.isArray(row.orders) || row.orders.length === 0) refuse("order action has no orders");
    const decoded = row.orders.map(decodeOrder);
    validateGrouping(row.grouping, decoded);
    const sold = new Map<string, bigint>();
    const ocoSold = new Map<string, bigint>();
    for (let i = 0; i < decoded.length; i += 1) {
      const item = decoded[i]!;
      if (!(item.notional > 0)) refuse("order notional is not positive");
      if (item.sellKey !== null) {
        const isOco = row.grouping === "positionTpsl" || (row.grouping === "normalTpsl" && i > 0);
        if (isOco) {
          const prev = ocoSold.get(item.sellKey) ?? 0n;
          if (item.sellUnits > prev) ocoSold.set(item.sellKey, item.sellUnits);
        } else {
          sold.set(item.sellKey, (sold.get(item.sellKey) ?? 0n) + item.sellUnits);
        }
      }
    }
    for (const [key, units] of ocoSold) {
      sold.set(key, (sold.get(key) ?? 0n) + units);
    }
    for (const [key, units] of sold) {
      const limit = limits.sellLimits[key];
      if (limit !== undefined && units > limit) refuse(`${units} of ${key} is above its ${limit} limit`);
    }
    const notional =
      row.grouping === "na"
        ? decoded.reduce((sum, item) => sum + item.notional, 0)
        : Math.max(...decoded.map((item) => item.notional));
    if (limits.maxOrderUsd !== null && notional > limits.maxOrderUsd) refuse(`order notional ${notional} USD exceeds the ${limits.maxOrderUsd} USD signing policy`);
    return;
  }
  if (action.type === "cancel") {
    const row = exactly(action, ["type", "cancels"], "cancel action");
    if (!Array.isArray(row.cancels) || row.cancels.length === 0) refuse("cancel action has no cancels");
    for (const cancel of row.cancels) {
      const item = exactly(cancel, ["a", "o"], "cancel");
      if (!Number.isSafeInteger(item.a) || (item.a as number) < 0 || !Number.isSafeInteger(item.o) || (item.o as number) < 0) {
        refuse("cancel asset or order id is not an integer");
      }
    }
    return;
  }
  const row = exactly(action, ["type", "asset", "isCross", "leverage"], "updateLeverage action");
  if (!Number.isSafeInteger(row.asset)) refuse("leverage asset is not an index");
  if (row.isCross !== false) refuse("only isolated leverage is signed");
  if (!Number.isSafeInteger(row.leverage) || (row.leverage as number) < 1) refuse("leverage is not a whole number of at least 1");
  if (limits.maxLeverage !== null && (row.leverage as number) > limits.maxLeverage) refuse(`leverage ${row.leverage as number} exceeds the ${limits.maxLeverage}x signing policy`);
}

export function assertHyperliquidWithdraw(action: WithdrawAction, policy: HypercoreWithdrawPolicy): void {
  const row = exactly(action, WITHDRAW_FIELDS, "withdraw");
  if (row.type !== "withdraw3") refuse("withdraw is not withdraw3");
  const expected = policy.isMainnet ? "Mainnet" : "Testnet";
  if (row.hyperliquidChain !== expected) refuse(`withdraw names ${String(row.hyperliquidChain)} but the signer is on ${expected}`);
  if (row.signatureChainId !== "0x66eee") refuse("withdraw signatureChainId is not 0x66eee");
  if (typeof row.destination !== "string" || !/^0x[0-9a-f]{40}$/.test(row.destination)) refuse("withdraw destination is not a lowercase evm address");
  const allowed = [policy.owner, ...policy.withdrawAllowlist].map((item) => item.toLowerCase());
  if (!allowed.includes(row.destination)) refuse("withdraw destination is not this wallet or allowlisted");
  if (typeof row.amount !== "string" || !/^(0|[1-9]\d*)(\.\d{0,5}[1-9])?$/.test(row.amount) || !(Number(row.amount) > 0)) refuse("withdraw amount is not a positive USD amount");
  if (policy.maxWithdrawUsd !== null && Number(row.amount) > policy.maxWithdrawUsd) refuse(`withdraw amount ${row.amount} USD exceeds the ${policy.maxWithdrawUsd} USD signing policy`);
  if (!Number.isSafeInteger(row.time) || (row.time as number) <= 0) refuse("withdraw time is not a millisecond timestamp");
}

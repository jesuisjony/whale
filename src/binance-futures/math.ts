import type { SymbolFilters } from "./types.js";

type ScaledDecimal = { value: bigint; scale: number };

const DECIMAL_PATTERN = /^(\d+)(?:\.(\d+))?$/;

function toDecimalString(input: string | number): string {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!DECIMAL_PATTERN.test(trimmed)) throw new Error(`invalid decimal value: ${input}`);
    return trimmed;
  }
  if (!Number.isFinite(input) || input < 0) throw new Error(`invalid numeric value: ${input}`);
  const fixed = input.toFixed(12).replace(/\.?0+$/, "");
  return fixed === "" ? "0" : fixed;
}

export function parseDecimal(input: string | number): ScaledDecimal {
  const text = toDecimalString(input);
  const match = DECIMAL_PATTERN.exec(text);
  if (!match) throw new Error(`invalid decimal value: ${input}`);
  const whole = match[1] ?? "0";
  const frac = match[2] ?? "";
  return { value: BigInt(`${whole}${frac}`), scale: frac.length };
}

export function formatDecimal(value: bigint, scale: number): string {
  if (value < 0n) throw new Error("decimal value must be non-negative");
  if (scale === 0) return value.toString();
  const digits = value.toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const frac = digits.slice(digits.length - scale).replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac}` : whole;
}

function alignScale(left: ScaledDecimal, right: ScaledDecimal): { a: bigint; b: bigint; scale: number } {
  const scale = Math.max(left.scale, right.scale);
  return {
    a: left.value * 10n ** BigInt(scale - left.scale),
    b: right.value * 10n ** BigInt(scale - right.scale),
    scale,
  };
}

export function compareDecimal(left: string | number, right: string | number): -1 | 0 | 1 {
  const { a, b } = alignScale(parseDecimal(left), parseDecimal(right));
  return a < b ? -1 : a > b ? 1 : 0;
}

export function roundToStep(value: string | number, step: string, mode: "floor" | "ceil" | "nearest" = "floor"): string {
  const stepDec = parseDecimal(step);
  if (stepDec.value <= 0n) throw new Error(`invalid step size: ${step}`);
  const { a, b, scale } = alignScale(parseDecimal(value), stepDec);
  const quotient = a / b;
  const remainder = a % b;
  let units = quotient;
  if (remainder > 0n) {
    if (mode === "ceil") units = quotient + 1n;
    else if (mode === "nearest" && remainder * 2n >= b) units = quotient + 1n;
  }
  return formatDecimal(units * b, scale);
}

export function floorToStep(value: string | number, step: string): string {
  return roundToStep(value, step, "floor");
}

export function roundPriceToTick(price: string | number, tickSize: string, direction: "floor" | "ceil" | "nearest" = "nearest"): string {
  return roundToStep(price, tickSize, direction);
}

export function applySlippagePrice(markPrice: number, side: "BUY" | "SELL", slippageBps: number, tickSize: string): string {
  if (!(markPrice > 0) || !Number.isFinite(markPrice)) throw new Error("mark price must be positive");
  const factor = side === "BUY" ? 1 + slippageBps / 10_000 : 1 - slippageBps / 10_000;
  if (factor <= 0) throw new Error("slippage reduces price to zero or below");
  const adjusted = markPrice * factor;
  const rounded = roundPriceToTick(adjusted, tickSize, side === "BUY" ? "ceil" : "floor");
  if (compareDecimal(rounded, "0") <= 0) throw new Error("slippage-adjusted price rounds to zero");
  return rounded;
}

export function computeNotionalUsd(quantity: string, price: string | number): number {
  const qty = Number(quantity);
  const px = Number(price);
  if (!Number.isFinite(qty) || !Number.isFinite(px)) throw new Error("invalid quantity or price");
  return Number((qty * px).toFixed(8));
}

export type SizedOrder = {
  quantity: string;
  price: string | null;
  referencePrice: number;
  notionalUsd: number;
};

export function sizeOrder(params: {
  filters: SymbolFilters;
  side: "BUY" | "SELL";
  type: "MARKET" | "LIMIT";
  quantity?: string;
  notionalUsd?: number;
  price?: string;
  markPrice: number;
  reduceOnly: boolean;
}): SizedOrder {
  const { filters, side, type, reduceOnly, markPrice } = params;
  if (!(markPrice > 0) || !Number.isFinite(markPrice)) throw new Error(`mark price for ${filters.symbol} must be positive`);
  let roundedPrice: string | null = null;
  let referencePrice = markPrice;
  if (type === "LIMIT") {
    if (!params.price) throw new Error("LIMIT order requires price");
    roundedPrice = roundPriceToTick(params.price, filters.tickSize, side === "BUY" ? "floor" : "ceil");
    if (compareDecimal(roundedPrice, "0") <= 0) throw new Error(`rounded LIMIT price for ${filters.symbol} must be positive`);
    if (compareDecimal(filters.minPrice, "0") > 0 && compareDecimal(roundedPrice, filters.minPrice) < 0) {
      throw new Error(`price ${roundedPrice} is below minPrice ${filters.minPrice} for ${filters.symbol}`);
    }
    if (compareDecimal(filters.maxPrice, "0") > 0 && compareDecimal(roundedPrice, filters.maxPrice) > 0) {
      throw new Error(`price ${roundedPrice} exceeds maxPrice ${filters.maxPrice} for ${filters.symbol}`);
    }
    referencePrice = Number(roundedPrice);
  }
  const stepSize = type === "MARKET" ? filters.marketStepSize : filters.stepSize;
  const minQty = type === "MARKET" ? filters.marketMinQty : filters.minQty;
  const maxQty = type === "MARKET" ? filters.marketMaxQty : filters.maxQty;
  const rawQuantity = params.quantity ?? (params.notionalUsd !== undefined ? params.notionalUsd / referencePrice : undefined);
  if (rawQuantity === undefined) throw new Error("order requires either quantity or notionalUsd");
  const quantity = floorToStep(rawQuantity, stepSize);
  if (compareDecimal(quantity, "0") <= 0) throw new Error(`rounded quantity for ${filters.symbol} is zero (stepSize ${stepSize})`);
  if (compareDecimal(minQty, "0") > 0 && compareDecimal(quantity, minQty) < 0) {
    throw new Error(`quantity ${quantity} is below minQty ${minQty} for ${filters.symbol}`);
  }
  if (compareDecimal(maxQty, "0") > 0 && compareDecimal(quantity, maxQty) > 0) {
    throw new Error(`quantity ${quantity} exceeds maxQty ${maxQty} for ${filters.symbol}`);
  }
  const notionalUsd = computeNotionalUsd(quantity, referencePrice);
  if (!reduceOnly && filters.minNotional > 0 && notionalUsd < filters.minNotional) {
    throw new Error(`order notional ${notionalUsd} USDT is below minNotional ${filters.minNotional} USDT for ${filters.symbol}`);
  }
  return { quantity, price: roundedPrice, referencePrice, notionalUsd };
}

export type SizedAlgoOrder = {
  quantity: string;
  triggerPrice: string;
  notionalUsd: number;
};

export function sizeAlgoOrder(params: {
  filters: SymbolFilters;
  side: "BUY" | "SELL";
  type: "STOP_MARKET" | "TAKE_PROFIT_MARKET";
  triggerPrice: string;
  quantity?: string;
  notionalUsd?: number;
  markPrice?: number;
}): SizedAlgoOrder {
  const { filters, side, type } = params;
  const direction = (type === "STOP_MARKET" && side === "BUY") || (type === "TAKE_PROFIT_MARKET" && side === "SELL") ? "ceil" : "floor";
  const triggerPrice = roundPriceToTick(params.triggerPrice, filters.tickSize, direction);
  if (compareDecimal(triggerPrice, "0") <= 0) throw new Error(`rounded triggerPrice for ${filters.symbol} must be positive`);
  if (compareDecimal(filters.minPrice, "0") > 0 && compareDecimal(triggerPrice, filters.minPrice) < 0) {
    throw new Error(`triggerPrice ${triggerPrice} is below minPrice ${filters.minPrice} for ${filters.symbol}`);
  }
  if (compareDecimal(filters.maxPrice, "0") > 0 && compareDecimal(triggerPrice, filters.maxPrice) > 0) {
    throw new Error(`triggerPrice ${triggerPrice} exceeds maxPrice ${filters.maxPrice} for ${filters.symbol}`);
  }
  const refPrice = params.markPrice && params.markPrice > 0 ? params.markPrice : Number(triggerPrice);
  const rawQuantity = params.quantity ?? (params.notionalUsd !== undefined ? params.notionalUsd / refPrice : undefined);
  if (rawQuantity === undefined) throw new Error("algo_order requires either quantity or notionalUsd");
  const quantity = floorToStep(rawQuantity, filters.marketStepSize);
  if (compareDecimal(quantity, "0") <= 0) throw new Error(`rounded quantity for ${filters.symbol} is zero (stepSize ${filters.marketStepSize})`);
  if (compareDecimal(filters.marketMinQty, "0") > 0 && compareDecimal(quantity, filters.marketMinQty) < 0) {
    throw new Error(`quantity ${quantity} is below minQty ${filters.marketMinQty} for ${filters.symbol}`);
  }
  if (compareDecimal(filters.marketMaxQty, "0") > 0 && compareDecimal(quantity, filters.marketMaxQty) > 0) {
    throw new Error(`quantity ${quantity} exceeds maxQty ${filters.marketMaxQty} for ${filters.symbol}`);
  }
  const notionalUsd = computeNotionalUsd(quantity, triggerPrice);
  return { quantity, triggerPrice, notionalUsd };
}

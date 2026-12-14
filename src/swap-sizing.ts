import { validSellAmount } from "./quote-hop.js";
import { acceptDecimals } from "./token-decimals.js";

function ratio(value: number): [bigint, bigint] {
  const [digits, exponent = "0"] = value.toString().split("e");
  const [whole, fraction = ""] = digits!.split(".");
  const scale = fraction.length - Number(exponent);
  return [BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, -scale)), 10n ** BigInt(Math.max(0, scale))];
}

export function fundedSellUnits(notionalUsd: number, price: number, decimals: number): string {
  if (acceptDecimals(decimals) === null || !Number.isFinite(price) || price <= 0 || !Number.isFinite(notionalUsd) || notionalUsd <= 0) return "0";
  const [unit, unitScale] = ratio(price);
  const [usd, usdScale] = ratio(notionalUsd);
  return ((usd * unitScale * 10n ** BigInt(decimals)) / (unit * usdScale)).toString();
}

export function sellInputError(sellAmount: string, decimals: number | null, price: number | null, notionalUsd: number | undefined, slippageBps: number): string | null {
  if (typeof sellAmount !== "string" || !validSellAmount(sellAmount)) return "sellAmount must be a positive integer in base units";
  if (decimals !== null && acceptDecimals(decimals) === null) return "invalid sell decimals";
  if (!Number.isInteger(slippageBps) || slippageBps < 0) return "invalid slippage";
  if (notionalUsd === undefined) return null;
  if (decimals === null) return "sell decimals unavailable";
  if (price === null || !Number.isFinite(price) || price <= 0) return "sell price unavailable";
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) return "invalid USD notional";
  const [unit, unitScale] = ratio(price);
  const [usd, usdScale] = ratio(notionalUsd);
  const actual = BigInt(sellAmount) * unit * usdScale;
  const expected = usd * unitScale * 10n ** BigInt(decimals);
  const difference = actual > expected ? actual - expected : expected - actual;
  return difference * 10000n > expected * BigInt(slippageBps) ? "sell input and USD notional disagree beyond slippage" : null;
}

export function coversSell(balance: number | bigint, reserve: number, decimals: number, sellAmount: string): boolean {
  const units = 10n ** BigInt(decimals);
  const [minimum, scale] = ratio(reserve);
  const [available, divisor] = typeof balance === "bigint" ? [balance, units] : ratio(balance);
  return available * units * scale >= (BigInt(sellAmount) * scale + minimum * units) * divisor;
}

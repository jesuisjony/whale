import type { RouteLeg } from "../domain.js";

export const NATIVE_ADDRESS = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
export const NATIVE_SELL = new Set([NATIVE_ADDRESS, "0x0000000000000000000000000000000000000000"]);

export function nativeValueRefusal(value: bigint, maxValueWei: bigint | null): string | null {
  return value < 0n || (maxValueWei !== null && value > maxValueWei) ? "native value exceeds the signing policy" : null;
}

export function routeValueRefusal(legs: readonly RouteLeg[], maxValueWei: bigint | null): string | null {
  if (maxValueWei === null) return null;
  for (const leg of legs) {
    if (!NATIVE_SELL.has(leg.sellAddress.toLowerCase())) continue;
    const refusal = nativeValueRefusal(BigInt(leg.sellAmount), maxValueWei);
    if (refusal) return refusal;
  }
  return null;
}

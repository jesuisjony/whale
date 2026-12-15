import { MAX_U128, lifiCharge } from "./lifi-steps.js";
import { swapTerms } from "./swap-terms.js";
import type { Hex } from "viem";

export type Market = Readonly<{ chain: number; sold: string; bought: string; debit: bigint }>;
export type Observation = { market: Market; observed: number; required: bigint };

export function outputTerms(chain: number, value: bigint, data: Hex) {
  const swap = swapTerms(data);
  if (swap?.provider !== "lifi" || (swap.deposit && value !== 0n)) return null;
  const { token, amount } = lifiCharge(swap.deposit, value);
  return { market: Object.freeze({ chain, sold: token.toLowerCase(), bought: swap.buyToken.toLowerCase(), debit: amount }), minimum: swap.minOut };
}

export function verified(market: Market, minimum: bigint, quote: Observation, now: number, maxAge: number) {
  return [now, maxAge, quote.observed, market.chain].every(n => Number.isSafeInteger(n) && n >= 0)
    && market.chain === quote.market.chain && market.sold === quote.market.sold && market.bought === quote.market.bought
    && market.debit === quote.market.debit && market.sold !== market.bought && market.debit > 0n && market.debit <= MAX_U128
    && quote.required > 0n && minimum >= quote.required && minimum <= MAX_U128
    && now >= quote.observed && now - quote.observed <= maxAge;
}

import { MAX_U128 } from "./lifi-steps.js";
import type { Market, Observation } from "./output-review.js";

export type Feed = Readonly<{
  chain: number;
  token: string;
  units: number;
  proxy: string;
  decimals: number;
  heartbeat: number;
}>;

export type Round = Readonly<{
  provider: string;
  chain: number;
  proxy: string;
  decimals: number;
  answer: bigint;
  updatedAt: number;
  roundId: bigint;
  answeredInRound: bigint;
}>;

function valid(feed: Feed, token: string, chain: number, round: Round, now: number) {
  return feed.chain === chain && round.chain === chain && feed.token === token
    && /^0x[a-f0-9]{40}$/.test(token) && /^0x[a-f0-9]{40}$/.test(feed.proxy)
    && round.provider === "chainlink-usd" && feed.proxy === round.proxy
    && [feed.units, feed.decimals].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 36)
    && round.decimals === feed.decimals && typeof round.answer === "bigint"
    && round.answer > 0n && round.answer < 2n ** 255n
    && typeof round.roundId === "bigint" && round.roundId > 0n && round.roundId < 2n ** 80n
    && round.answeredInRound === round.roundId
    && Number.isSafeInteger(feed.heartbeat) && feed.heartbeat > 0
    && Number.isSafeInteger(round.updatedAt) && round.updatedAt > 0
    && round.updatedAt <= now && now - round.updatedAt <= feed.heartbeat;
}

export function marketFloor(market: Market, feeds: readonly [Feed, Feed], rounds: readonly [Round | null, Round | null], now: number): Observation | null {
  const [sold, bought] = feeds;
  const [input, output] = rounds;
  if (!input || !output || !Number.isSafeInteger(now) || !Number.isSafeInteger(market.chain)
    || market.chain <= 0 || market.sold === market.bought || sold.proxy === bought.proxy
    || typeof market.debit !== "bigint" || market.debit <= 0n || market.debit > MAX_U128
    || !valid(sold, market.sold, market.chain, input, now)
    || !valid(bought, market.bought, market.chain, output, now)) return null;
  const numerator = market.debit * input.answer * 10n ** BigInt(bought.units + bought.decimals);
  const denominator = output.answer * 10n ** BigInt(sold.units + sold.decimals);
  const required = (numerator + denominator - 1n) / denominator;
  if (required > MAX_U128) return null;
  return { market: { ...market }, required, observed: Math.min(input.updatedAt, output.updatedAt) };
}

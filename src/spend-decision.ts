import { BigNumber } from "bignumber.js";

export type SpendStatus = "reserved" | "committed" | "released";

export function reserveDecision(input: {
  existing: SpendStatus | null;
  spent: BigNumber.Value;
  usd: number;
  cap: number;
  scoped?: { spent: BigNumber.Value; cap: number };
  chain?: { spent: BigNumber.Value; cap: number };
}): "reserved" | "exists" | "cap" {
  if (input.existing === "reserved" || input.existing === "committed") return "exists";
  const exceeds = ({ spent, cap }: { spent: BigNumber.Value; cap: number }) => !new BigNumber(spent).plus(input.usd).lte(cap);
  if (!(input.usd > 0) || !Number.isFinite(input.usd) || exceeds(input)) return "cap";
  if (input.scoped && exceeds(input.scoped)) return "cap";
  if (input.chain && exceeds(input.chain)) return "cap";
  return "reserved";
}

export type SpendRow = { usd: number; day: string; status: SpendStatus; strategyId: string; chainKey?: string };

export function spendTotals(rows: ReadonlyMap<string, SpendRow>, day: string, strategyId: string, chainKey: string | undefined): { total: number; scoped: number; chain: number } {
  const spent = exactSpendTotals(rows, day, strategyId, chainKey);
  return { total: spent.total.toNumber(), scoped: spent.scoped.toNumber(), chain: spent.chain.toNumber() };
}

export function exactSpendTotals(rows: ReadonlyMap<string, SpendRow>, day: string, strategyId: string, chainKey: string | undefined) {
  const spent = { total: new BigNumber(0), scoped: new BigNumber(0), chain: new BigNumber(0) };
  for (const row of rows.values()) {
    if (row.day !== day || (row.status !== "reserved" && row.status !== "committed")) continue;
    spent.total = spent.total.plus(row.usd);
    if (row.strategyId === strategyId) spent.scoped = spent.scoped.plus(row.usd);
    if (chainKey !== undefined && row.chainKey === chainKey) spent.chain = spent.chain.plus(row.usd);
  }
  return spent;
}

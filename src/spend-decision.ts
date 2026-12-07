export type SpendStatus = "reserved" | "committed" | "released";

export function reserveDecision(input: {
  existing: SpendStatus | null;
  spent: number;
  usd: number;
  cap: number;
  scoped?: { spent: number; cap: number };
  chain?: { spent: number; cap: number };
}): "reserved" | "exists" | "cap" {
  if (input.existing === "reserved" || input.existing === "committed") return "exists";
  if (!(input.usd > 0) || input.spent + input.usd > input.cap) return "cap";
  if (input.scoped && input.scoped.spent + input.usd > input.scoped.cap) return "cap";
  if (input.chain && input.chain.spent + input.usd > input.chain.cap) return "cap";
  return "reserved";
}

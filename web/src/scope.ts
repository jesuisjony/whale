import type { Limits, Policy } from "./api.js";

export type Scope = { can: string[]; cannot: string[] };

const usd = (value: number) => `${value.toLocaleString("en-US")} USD`;

export function agentScope(policy: Policy, limits: Limits): Scope {
  const chains = limits.chains.filter((chain) => policy.chains.includes(chain));
  const actions = limits.actions.filter((action) => policy.actions.includes(action));
  const maxTxUsd = Math.min(limits.maxTxUsd, policy.maxTxUsd);
  const dailyUsd = Math.min(limits.dailyUsd, policy.dailyUsd);
  const where = chains.length > 0 ? chains.join(", ") : "no chain";
  const caps = `up to ${usd(maxTxUsd)} each and ${usd(dailyUsd)} a day`;
  const tokens = policy.tokenAllowlist === null ? "" : ", only tokens on the wallet's token list";
  const can = [`Read balances, deposit addresses, quotes, and network costs on ${where}`];
  const cannot: string[] = [];
  if (actions.includes("swap")) can.push(`Swap on ${where}, ${caps}, with slippage up to ${policy.maxSlippageBps} bps${tokens}`);
  else cannot.push("Swap");
  if (actions.includes("transfer")) can.push(`Transfer on ${where}, ${caps}, only to the wallet's ${policy.destinations.length} saved destination${policy.destinations.length === 1 ? "" : "s"}${tokens}`);
  else cannot.push("Transfer");
  if (actions.includes("bridge")) can.push(`Bridge on ${where}, ${caps}, only to the wallet's ${policy.destinations.length} saved destination${policy.destinations.length === 1 ? "" : "s"}${tokens}`);
  else cannot.push("Bridge");
  if (actions.includes("binance_perp") && chains.length) can.push("Read Binance Futures account data and simulate orders");
  if (policy.approvalAboveUsd === 0) can.push("Ask you for passkey approval on every eligible send");
  else if (policy.approvalAboveUsd !== null) can.push(`Ask you to approve with your passkey any send above ${usd(policy.approvalAboveUsd)}`);
  cannot.push(
    "Sign or send anything while hosted sends are in beta. Swaps, transfers, and bridges are planned only",
    "Send to an address that is not on the wallet's destination list",
    "Change its limits, the wallet policy, the destination list, or the freeze, or approve its own requests",
    "Reach your other wallets, or read a key or seed phrase",
  );
  return { can, cannot };
}

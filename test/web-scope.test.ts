import assert from "node:assert/strict";
import test from "node:test";
import type { Limits, Policy } from "../web/src/api.js";
import { agentScope } from "../web/src/scope.js";

const policy: Policy = {
  version: 1,
  chains: ["base", "solana"],
  actions: ["swap", "transfer"],
  maxTxUsd: 100,
  dailyUsd: 500,
  approvalAboveUsd: null,
  maxSlippageBps: 50,
  destinations: [{ family: "evm", address: `0x${"22".repeat(20)}`, label: "cold" }],
  tokenAllowlist: null,
};
const limits: Limits = { chains: ["base"], actions: ["swap", "transfer"], maxTxUsd: 25, dailyUsd: 1000 };

test("the consent scope names the chains, caps, slippage, and destinations the agent gets", () => {
  const scope = agentScope(policy, limits);
  assert.deepEqual(scope.can, [
    "Read balances, deposit addresses, quotes, and network costs on base",
    "Swap on base, up to 25 USD each and 500 USD a day, with slippage up to 50 bps",
    "Transfer on base, up to 25 USD each and 500 USD a day, only to the wallet's 1 saved destination",
  ]);
  assert.ok(scope.cannot.includes("Bridge"));
  assert.ok(scope.cannot.includes("Sign or send anything while hosted sends are in beta. Swaps, transfers, and bridges are planned only"));
  assert.ok(scope.cannot.includes("Send to an address that is not on the wallet's destination list"));
});

test("an action left unchecked moves to cannot, and a token list and approval threshold are named", () => {
  const scope = agentScope({ ...policy, approvalAboveUsd: 1000, tokenAllowlist: [], actions: ["swap", "transfer", "bridge"] }, { ...limits, actions: ["swap", "bridge"] });
  assert.equal(scope.can[1], "Swap on base, up to 25 USD each and 500 USD a day, with slippage up to 50 bps, only tokens on the wallet's token list");
  assert.equal(scope.can[2], "Bridge on base, up to 25 USD each and 500 USD a day, only to the wallet's 1 saved destination, only tokens on the wallet's token list");
  assert.ok(scope.can.includes("Ask you to approve with your passkey any send above 1,000 USD"));
  assert.ok(!scope.can.some((line) => line.startsWith("Transfer")));
  assert.equal(scope.cannot[0], "Transfer");
});

test("limits wider than the wallet policy are shown at the policy's bound", () => {
  const scope = agentScope(policy, { chains: ["base", "ethereum"], actions: ["swap"], maxTxUsd: 10_000, dailyUsd: 10_000 });
  assert.equal(scope.can[1], "Swap on base, up to 100 USD each and 500 USD a day, with slippage up to 50 bps");
  const none = agentScope(policy, { ...limits, chains: [] });
  assert.equal(none.can[0], "Read balances, deposit addresses, quotes, and network costs on no chain");
});

test("partial approval must apply below the transaction cap", async () => {
  const { profile, validThreshold } = await import("../web/src/profiles.js");
  assert.deepEqual([null, 0, 1].map(profile), ["Full", "Manual", "Partial"]);
  for (const invalid of [NaN, -1, 10, Infinity]) assert.equal(validThreshold(invalid, 10), false);
  assert.equal(validThreshold(0.5, 10), true);
  assert.ok(agentScope({ ...policy, approvalAboveUsd: 0 }, limits).can.some((s) => s.includes("every eligible send")));
});

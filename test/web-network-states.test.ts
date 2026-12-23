import assert from "node:assert/strict";
import test from "node:test";
import { networkStates } from "../web/src/network-states.js";
import { onboardingNetworks } from "../web/src/onboarding.js";

test("a partial policy leaves other hosted networks visible without enabling them", () => {
  const policy = ["base", "blast"];
  const hosted = onboardingNetworks(["scroll", "blast", "base", "optimism"]);
  assert.deepEqual(networkStates(hosted, policy), [
    { chain: "scroll", status: "Not enabled" },
    { chain: "base", status: "Allowed" },
    { chain: "optimism", status: "Not enabled" },
  ]);
  assert.deepEqual(policy, ["base", "blast"]);
});

test("a full policy allows every network in hosted order", () => {
  assert.deepEqual(networkStates(["base", "solana"], ["solana", "base"]), [
    { chain: "base", status: "Allowed" },
    { chain: "solana", status: "Allowed" },
  ]);
});

import assert from "node:assert/strict";
import test from "node:test";
import { onboardingNetworks } from "../web/src/onboarding.js";

test("the policy picker excludes retired networks without mutating historical lists", () => {
  const current = ["arbitrum", "solana", "base"];
  const stale = Object.freeze(["blast", ...current, " Blast "]);
  assert.deepEqual(onboardingNetworks(stale), current);
  assert.deepEqual(onboardingNetworks(current), current);
  assert.deepEqual(onboardingNetworks(["blast"]), []);
  assert.deepEqual(stale, ["blast", ...current, " Blast "]);
});

test("unusable metadata offers no networks", () => {
  for (const input of [undefined, null, "base", ["base", {}], ["solana", " "]]) {
    assert.deepEqual(onboardingNetworks(input), []);
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { nextStep } from "../web/src/next-step.js";

test("guidance follows setup, pairing and funding readiness, with pending reviews first", () => {
  const active = { level: "enclave" as const, status: "active" as const, addresses: [{ family: "evm", address: "fixture" }] };
  const pending = { ...active, status: "pending" as const };
  assert.equal(nextStep(undefined, false).target, "create");
  assert.equal(nextStep(pending, false).label, "Finish passkey setup");
  assert.equal(nextStep({ ...pending, level: "self_hosted" }, false).label, "Set up your signer");
  assert.equal(nextStep(active, false, false).label, "Connect an agent");
  assert.equal(nextStep(active, false, true).target, "addresses");
  assert.equal(nextStep({ ...active, addresses: [] }, false, true).target, "agents");
  assert.equal(nextStep({ ...active, status: "frozen" }, false, true).target, "freeze");
  assert.equal(nextStep(active, true, true).target, "approvals");
});

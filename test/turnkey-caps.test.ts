import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { manifestPolicyDocument, parseDeploymentManifest, verifyTurnkeyPolicies } from "../src/deployment-manifest.js";
import { delegationFromEnv, expectedPolicies } from "../src/gateway/turnkey.js";

const delegateUserId = "11111111-1111-4111-8111-111111111111";
const walletId = "22222222-2222-4222-8222-222222222222";
const solanaAddress = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const router = "0x1111111111111111111111111111111111111111";
const routers = { 8453: [router] };

test("delegated Turnkey policies only limit native value when explicitly configured", () => {
  const env = { TURNKEY_DELEGATE_API_PUBLIC_KEY: "02" + "ab".repeat(32), ROUTER_ALLOWLIST_JSON: JSON.stringify(routers) };
  for (const raw of [undefined, "0", "101"]) {
    const config = delegationFromEnv({ ...env, MAX_NATIVE_VALUE_WEI: raw });
    assert.ok(config);
    const policies = expectedPolicies({
      config, delegateUserId, walletId, solanaAddress,
      policy: { version: 1, chains: ["base"], actions: ["swap"], maxTxUsd: 6, dailyUsd: 10, approvalAboveUsd: null, maxSlippageBps: 50, destinations: [], tokenAllowlist: null },
    });
    const swap = policies.find((row) => row.condition.includes("eth.tx.chain_id == 8453"));
    assert.ok(swap);
    assert.match(swap.condition, /eth\.tx\.gas <=/);
    if (raw === undefined) assert.doesNotMatch(swap.condition, /eth\.tx\.value/);
    else assert.ok(swap.condition.includes(`eth.tx.value <= ${raw}`));
  }
});

test("manifest and executor share the optional native limit and detect a stale policy independently of USD caps", () => {
  const manifest = {
    version: 1,
    turnkey: { userId: delegateUserId, wallets: { evm: walletId, solana: walletId, hyperliquid: null }, evmAddress: router, solanaAddress, hyperliquidAddress: null },
    routers,
  };
  const env = { WALLET_DEPLOYMENT_MANIFEST_JSON: JSON.stringify(manifest), MAX_USD_PER_TRADE: "6", DAILY_USD_CAP: "10" };
  assert.equal(loadConfig(env).maxValueWei, null);
  const expected = manifestPolicyDocument(parseDeploymentManifest(manifest));
  assert.doesNotMatch(JSON.stringify(expected), /eth\.tx\.value/);
  const actual = manifestPolicyDocument(parseDeploymentManifest({ ...manifest, maxValueWei: "101" }));
  assert.match(JSON.stringify(actual), /eth\.tx\.value <= 101/);
  assert.equal(verifyTurnkeyPolicies(expected, actual).ok, false);
  assert.throws(() => loadConfig({ ...env, MAX_NATIVE_VALUE_WEI: "101" }), /disagree on the native value cap/);
});

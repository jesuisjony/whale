import assert from "node:assert/strict";
import test from "node:test";
import { chainByKey, DEFAULT_EVM_FEE_LIMITS } from "../src/chains.js";
import { requireDataFeeCoverage } from "../src/config/guard.js";

test("every enabled rollup needs its own data fee budget", () => {
  const enabledChainKeys = new Set(["base", "optimism", "scroll"]);
  const config = { enabledChainKeys, evmFeeLimits: DEFAULT_EVM_FEE_LIMITS };
  assert.doesNotThrow(() => requireDataFeeCoverage(config));
  for (const key of enabledChainKeys) {
    const spec = chainByKey(key);
    assert.ok(spec?.chain.kind === "evm");
    const id = spec.chain.chainId;
    const evmFeeLimits = { ...DEFAULT_EVM_FEE_LIMITS };
    evmFeeLimits[id] = { ...evmFeeLimits[id], l1: undefined };
    assert.throws(() => requireDataFeeCoverage({ ...config, evmFeeLimits }), /data fee budget/);
    delete evmFeeLimits[id];
    assert.throws(() => requireDataFeeCoverage({ ...config, evmFeeLimits }), /data fee budget/);
  }
  assert.throws(() => requireDataFeeCoverage({ ...config, enabledChainKeys: new Set(["blast"]) }), /data fee budget/);
  assert.doesNotThrow(() => requireDataFeeCoverage({ enabledChainKeys: new Set(), evmFeeLimits: {} }));
});

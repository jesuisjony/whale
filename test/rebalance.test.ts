import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import type { ExecutorDeps } from "../src/executor.js";
import { createExecutor, createExecutorApp } from "../src/executor-server.js";
import { planRebalance, type ChainAddress } from "../src/rebalance.js";
import { landedSend } from "./fixtures.js";

const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const lookalike = mint.replace("EPj", "Epj");
const evm = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

function plan(destination: ChainAddress, ownAddresses: readonly ChainAddress[], allowlist: readonly ChainAddress[]) {
  return planRebalance({
    quotes: [{ provider: "lifi", feeUsd: 0.01, amountInUsd: 10, destination }],
    maxBridgeUsd: 25,
    maxFeeBps: 50,
    spentBridgeUsd: 0,
    dailyBridgeCap: 50,
    ownAddresses,
    allowlist,
  });
}

test("a solana destination that differs only in case is refused, and the exact one keeps its case", () => {
  const owner = { chainKey: "solana", address: mint };
  const refused = plan({ chainKey: "solana", address: lookalike }, [owner, { chainKey: "solana", address: lookalike }], [owner]);
  assert.equal(refused.kind, "skip");
  const sent = plan(owner, [owner], [owner]);
  assert.equal(sent.kind, "would_send");
  assert.deepEqual(sent.quote?.destination, { chainKey: "solana", address: mint });
});

test("the same address on two chains is two identities", () => {
  const onBase = { chainKey: "base", address: evm };
  const onArbitrum = { chainKey: "arbitrum", address: evm };
  assert.equal(plan(onArbitrum, [onBase, onArbitrum], [onBase]).kind, "skip");
  assert.equal(plan(onArbitrum, [onBase], [onBase, onArbitrum]).kind, "skip");
  assert.equal(plan(onArbitrum, [onArbitrum], [onArbitrum]).kind, "would_send");
});

test("evm addresses still compare without case", () => {
  const destination = { chainKey: "base", address: evm };
  const result = plan(destination, [{ chainKey: "base", address: evm.toLowerCase() }], [{ chainKey: "base", address: evm.toUpperCase().replace("0X", "0x") }]);
  assert.equal(result.kind, "would_send");
  assert.equal(result.quote?.destination.address, evm);
});

test("/rebalance pairs an owner address only with enabled chains of its family", async () => {
  const bearer = "a".repeat(16);
  const config = loadConfig({ EXECUTOR_AUTH_TOKEN: bearer, RESOLVER_AUTH_TOKEN: "resolver-token-123456", OWNER_WITHDRAW_ADDRESSES: `${mint},${evm}` });
  const runtime: ExecutorDeps = {
    config,
    mode: "dry_run",
    spentTodayUsd: 0,
    quoteHop: async () => ({ priceImpactPct: null, feeUsd: 0, buyAmount: "0" }),
    markPrice: async () => null,
    send: async () => landedSend(),
  };
  const app = await createExecutorApp(config, runtime, null, [], []);
  const post = (address: string, chainKey = "solana") =>
    app.inject({
      method: "POST",
      url: "/rebalance",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      payload: { quotes: [{ provider: "lifi", feeUsd: 0.01, amountInUsd: 10, destination: { chainKey, address } }], ownAddresses: [{ chainKey, address }] },
    });
  assert.equal((await post(lookalike)).json().kind, "skip");
  assert.equal((await post(mint)).json().kind, "would_send");
  assert.equal((await post(mint.toLowerCase(), "base")).json().kind, "skip");
  assert.equal((await post(mint, "hypercore")).json().kind, "skip");
  assert.equal((await post(evm, "ethereum")).json().kind, "skip");
  assert.equal((await post(evm.toLowerCase(), "base")).json().kind, "would_send");
  await app.close();
});

test("rebalance ranks only the requested delivery asset and defaults to the sold asset", () => {
  const destination = { chainKey: "solana", address: mint };
  const base = plan(destination, [destination], [destination]);
  assert.equal(base.kind, "would_send");
  const stable = { ...base.quote, asset: "USDC", executable: true };
  const gas = { ...stable, provider: "relay" as const, toAsset: "SOL", feeUsd: 0, executable: false };
  const input = {
    asset: stable.asset, quotes: [gas, stable], ownAddresses: [destination], allowlist: [destination],
    maxBridgeUsd: null, maxFeeBps: null, spentBridgeUsd: 0, dailyBridgeCap: null,
  };
  assert.deepEqual(planRebalance(input).quote, stable);
  const requested = planRebalance({ ...input, toAsset: gas.toAsset });
  assert.equal(requested.kind, "would_send");
  assert.deepEqual(requested.quote, gas);
  assert.equal(requested.executableAlternative, null);
});

test("/rebalance uses the Turnkey signer with empty destination lists and rejects request-supplied ownership", async () => {
  const bearer = "a".repeat(16);
  const config = loadConfig({ EXECUTOR_AUTH_TOKEN: bearer, ENABLED_CHAINS: "base,solana" });
  const signer = {
    backend: "turnkey" as const,
    evmAddress: () => evm,
    solanaAddress: () => mint,
    signEvm: async () => assert.fail(),
    signSolana: async () => assert.fail(),
    signHyperliquid: async () => assert.fail(),
  };
  const app = await createExecutorApp(config, createExecutor(config, signer, null).deps, signer, [], []);
  const post = async (destination: ChainAddress, ownAddresses: ChainAddress[] = []) => (await app.inject({
    method: "POST",
    url: "/rebalance",
    headers: { authorization: `Bearer ${bearer}` },
    payload: { quotes: [{ provider: "lifi", feeUsd: 0.01, amountInUsd: 10, destination }], ownAddresses },
  })).json().kind;
  try {
    assert.equal(await post({ chainKey: "base", address: evm.toLowerCase() }), "would_send");
    assert.equal(await post({ chainKey: "solana", address: mint }), "would_send");
    for (const destination of [
      { chainKey: "base", address: mint },
      { chainKey: "solana", address: lookalike },
      { chainKey: "arbitrum", address: evm },
      { chainKey: "base", address: "0x" + "aa".repeat(20) },
    ]) assert.equal(await post(destination, [destination]), "skip");
  } finally {
    await app.close();
  }
});

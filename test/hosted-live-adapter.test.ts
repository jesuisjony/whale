import assert from "node:assert/strict";
import test from "node:test";
import { QUOTE_ASSETS } from "../src/chains.js";
import { defaultIo, NATIVE_ADDRESS, type EvmRpc } from "../src/broadcast.js";
import { assertLiveEdges, loadConfig } from "../src/config.js";
import { createExecutor } from "../src/executor-server.js";
import { hostedLive } from "../src/executor-server/hosted-live.js";
import { withPolicy, type TransactionSigner } from "../src/managed-signer.js";
import { createNonceManager } from "../src/nonce.js";
import { CAPS, SETTLER, zeroExData } from "./fixtures.js";

function harness(env: NodeJS.ProcessEnv = {}) {
  const owner = "0x" + "11".repeat(20);
  const to = "0x" + "22".repeat(20);
  const router = "0x" + "33".repeat(20);
  const config = loadConfig({
    ...CAPS,
    ROUTER_ALLOWLIST_JSON: JSON.stringify({ 42161: [router] }),
    ...env,
    WHALE_BROADCAST: "true",
    DISABLED_CHAINS: "base,blast,optimism,scroll",
    RPC_URL_42161: "https://fake.invalid",
    OWNER_WITHDRAW_ADDRESSES: to,
  });
  assertLiveEdges(config, env);
  const events: string[] = [];
  const signer: TransactionSigner = withPolicy({
    backend: "turnkey",
    evmAddress: () => owner,
    solanaAddress: () => null,
    signSolana: async () => assert.fail(),
    signHyperliquid: async () => assert.fail(),
    async signEvm(input) {
      events.push("sign");
      assert.equal(input.to, input.purpose === "swap" ? router : to);
      return "0x1234";
    },
  }, config);
  const rpc: EvmRpc = {
    fees: async () => ({ maxFeePerGas: 1000n, maxPriorityFeePerGas: 100n }),
    pendingNonce: async () => 0,
    confirmedNonce: async () => 0,
    estimateGas: async () => 21000n,
    simulate: async () => undefined,
    sendRaw: async () => { events.push("broadcast"); },
    receipt: async () => ({ status: "success", gasUsed: 21000n, effectiveGasPrice: 1n, l1Fee: 0n }),
    seen: async () => true,
    balance: async () => 10n ** 18n,
    checkChain: async () => undefined,
  };
  const runtime = createExecutor(config, signer, null, { priceOf: () => 1000 }).deps;
  const io = { ...defaultIo(config), evm: () => rpc, nonces: createNonceManager() };
  const send = hostedLive(config, signer, runtime, io);
  return { send, owner, to, events, runtime, router, rpc };
}

test("without swap settings hosted live transfers check the reserve and kill switch before Turnkey and journal the receipt", async () => {
  const { send, owner, to, events, runtime } = harness();
  const request = { kind: "transfer", mode: "live", chainKey: "arbitrum", token: NATIVE_ADDRESS, amount: "1000000000000000", to, idempotencyKey: "transfer-1" } as const;
  const call = () => send(request, 1, owner, "agent");
  runtime.recordSpend = async () => "cap";
  assert.equal((await call()).status, "skipped");
  runtime.recordSpend = async () => { events.push("reserve"); return "reserved"; };
  runtime.commitSpend = async () => { events.push("commit"); };
  runtime.releaseSpend = async () => { events.push("release"); };
  runtime.recordTx = async (_key, tx) => { events.push(tx.outcome); };
  assert.equal((await send(request, 0.5, owner, "agent")).status, "skipped");
  assert.equal((await send(request, 6, owner, "agent")).status, "skipped");
  assert.equal((await send({ ...request, to: owner }, 1, owner, "agent")).status, "skipped");
  assert.equal((await send({ ...request, chainKey: "base" }, 1, owner, "agent")).status, "skipped");
  assert.equal((await send(request, 1, to, "agent")).status, "skipped");
  assert.deepEqual(events, []);
  let reads = 0;
  runtime.killSwitchEnabled = async () => ++reads === 2;
  assert.equal((await call()).status, "skipped");
  assert.deepEqual(events.splice(0), ["reserve", "release"]);
  assert.equal((await call()).status, "sent");
  assert.deepEqual(events, ["reserve", "sign", "pending", "broadcast", "landed", "commit"]);
});

const swapSettings = {
  ZEROX_API_KEY: "zeroex-key",
  KYBERSWAP_CLIENT_ID: "rocket-trader",
  ZEROX_SETTLER_ALLOWLIST_JSON: JSON.stringify({ 42161: [SETTLER] }),
};

function swapHarness(env: NodeJS.ProcessEnv) {
  const { send, owner, events, runtime, router, rpc } = harness(env);
  const sellToken = QUOTE_ASSETS.arbitrum.find((asset) => asset.symbol === "USDC")!.address;
  const buyToken = QUOTE_ASSETS.arbitrum.find((asset) => asset.symbol === "WETH")!.address;
  const sellAmount = "1000000";
  const buyAmount = "1000000000000000";
  const data = zeroExData("0x01", { recipient: owner, buyToken, minOut: 999000000000000n }, { token: sellToken, amount: BigInt(sellAmount) });
  runtime.priceOf = (holding) => holding.address === sellToken ? 1 : 1000;
  runtime.readBalance = async () => 10;
  runtime.readTokenDecimals = async ({ address }) => address === sellToken ? 6 : 18;
  runtime.screenToken = async () => "allow";
  runtime.liquidityOf = async () => 2000000;
  runtime.quoteHop = async (hop) => {
    if (hop.sellAddress !== sellToken || hop.buyAddress !== buyToken || hop.sellAmount !== sellAmount) return { priceImpactPct: null, feeUsd: 0, buyAmount: "0" };
    return {
      priceImpactPct: 0, feeUsd: 0, buyAmount, signable: true, provider: "zeroex", taker: owner, quotedAtMs: Date.now(),
      raw: { liquidityAvailable: true, buyAmount, issues: { allowance: null }, transaction: { to: router, data, value: "0", gas: "100000" } },
    };
  };
  rpc.balance = async () => events.includes("broadcast") ? BigInt(buyAmount) : 0n;
  const request = { kind: "swap", mode: "live", chainKey: "arbitrum", sellToken, buyToken, sellAmount, slippageBps: 50, taker: owner, idempotencyKey: "hosted-swap" } as const;
  return { events, swap: () => send(request, 1, owner, "agent") };
}

for (const missing of Object.keys(swapSettings)) {
  test(`hosted live swap refuses before signing without ${missing}`, async () => {
    const { events, swap } = swapHarness({ ...swapSettings, [missing]: "" });
    const result = await swap();
    assert.equal(result.status, "skipped");
    assert.ok("reason" in result && result.reason.includes(missing));
    assert.deepEqual(events, []);
  });
}

test("hosted live swap signs the exact input for its own recipient and sends it through RPC", async () => {
  const { events, swap } = swapHarness(swapSettings);
  const result = await swap();
  assert.equal(result.status, "sent");
  assert.deepEqual(events, ["sign", "broadcast"]);
});

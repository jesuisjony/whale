import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import type { WalletCommand } from "../src/commands.js";
import { bridgeRunner, liveBridge, type BridgeRunner, type LiveBridge } from "../src/local-bridge.js";
import type { LocalSend } from "../src/local-sends.js";
import { callTool } from "../src/mcp-server.js";
import type { BridgeQuote } from "../src/rebalance.js";
import { spendJournal } from "../src/spend.js";

const OWN = `0x${"22".repeat(20)}`;
const STRANGER = `0x${"44".repeat(20)}`;
const CAPS = { MAX_USD_PER_TRADE: "20", DAILY_USD_CAP: "50", MAX_BRIDGE_USD: "20", DAILY_BRIDGE_USD_CAP: "50", MAX_BRIDGE_FEE_BPS: "50" };
const ENV = { OWNER_WITHDRAW_ADDRESSES: OWN, ENABLED_CHAINS: "base,arbitrum", RPC_URL_8453: "http://base.invalid", ...CAPS };

const command = (overrides: Partial<LiveBridge> = {}): LiveBridge => ({
  kind: "bridge",
  mode: "live",
  idempotencyKey: "b1",
  fromChainKey: "base",
  destination: { chainKey: "arbitrum", address: OWN },
  asset: "USDC",
  amount: "10000000",
  ...overrides,
});

const quote = (provider: BridgeQuote["provider"], feeUsd: number): BridgeQuote => ({ provider, executable: provider === "lifi" || provider === "across", feeUsd, amountInUsd: 10, destination: { chainKey: "arbitrum", address: OWN } });

function spyRunner(quotes: BridgeQuote[]) {
  const calls: string[] = [];
  const runner: BridgeRunner = {
    quotes: async () => (calls.push("quotes"), quotes),
    execute: async (order) => (calls.push(`execute ${order.provider}`), { status: "signed", provider: order.provider === "across" ? "across" : "lifi", reason: "held", txs: [] }),
  };
  return { runner, calls };
}

async function bridgeWith(env: NodeJS.ProcessEnv, item: LiveBridge, quotes = [quote("lifi", 0.01)], tierFor?: (chainKey: string) => "live" | "dry_run" | "disabled") {
  const spy = spyRunner(quotes);
  const result = await liveBridge({ config: loadConfig(env), owner: OWN, tierFor, jobs: [], runner: spy.runner }, item);
  return { result, calls: spy.calls };
}

test("a live bridge with any of its five caps unset goes on to quote and run", async () => {
  for (const name of [...Object.keys(CAPS), "all"]) {
    const env: NodeJS.ProcessEnv = { ...ENV };
    for (const cap of name === "all" ? Object.keys(CAPS) : [name]) delete env[cap];
    const { result, calls } = await bridgeWith(env, command());
    assert.doesNotMatch(result.reason, /is not set/, name);
    assert.ok(calls.length > 0, name);
  }
});

test("the bridge caps have no default and refuse a malformed value", () => {
  const config = loadConfig({});
  assert.deepEqual([config.maxBridgeUsd, config.dailyBridgeUsdCap, config.maxBridgeFeeBps], [null, null, null]);
  assert.throws(() => loadConfig({ MAX_BRIDGE_FEE_BPS: "1.5" }), /MAX_BRIDGE_FEE_BPS must be a whole number/);
  assert.throws(() => loadConfig({ MAX_BRIDGE_USD: "0" }), /MAX_BRIDGE_USD must be a positive number/);
  assert.equal(loadConfig({ MAX_BRIDGE_FEE_BPS: "0" }).maxBridgeFeeBps, 0);
});

test("a live bridge above MAX_USD_PER_TRADE or MAX_BRIDGE_USD is refused before any quote", async () => {
  const perTrade = await bridgeWith({ ...ENV, MAX_USD_PER_TRADE: "5" }, command());
  assert.deepEqual([perTrade.result.reason, perTrade.calls], ["notional exceeds 5 USD", []]);
  const bridgeCap = await bridgeWith({ ...ENV, MAX_BRIDGE_USD: "5" }, command());
  assert.deepEqual([bridgeCap.result.reason, bridgeCap.calls], ["10 USD is over the 5 USD bridge cap", []]);
});

test("a live bridge off the owner allowlist or on a chain not live is refused before any quote", async () => {
  const foreign = await bridgeWith(ENV, command({ destination: { chainKey: "arbitrum", address: STRANGER } }));
  assert.deepEqual([foreign.result.reason, foreign.calls], ["the destination is not on the owner allowlist", []]);
  const tiered = await bridgeWith(ENV, command(), undefined, (chainKey) => (chainKey === "arbitrum" ? "dry_run" : "live"));
  assert.deepEqual([tiered.result.reason, tiered.calls], ["chain is not enabled for live sends", []]);
});

test("a live bridge signs only through LI.FI or Across, the cheapest inside the fee cap", async () => {
  const relayOnly = await bridgeWith(ENV, command(), [quote("relay", 0.001)]);
  assert.deepEqual([relayOnly.result.status, relayOnly.result.reason, relayOnly.calls], ["skipped", "no LI.FI or Across route. Relay is quote-only", ["quotes"]]);
  const overFee = await bridgeWith(ENV, command(), [quote("lifi", 0.06)]);
  assert.deepEqual([overFee.result.reason, overFee.calls], ["no bridge quote inside the fee cap and allowlist", ["quotes"]]);
  const cheapest = await bridgeWith(ENV, command(), [quote("relay", 0.001), quote("lifi", 0.03), quote("across", 0.02)]);
  assert.deepEqual([cheapest.result.status, cheapest.result.provider, cheapest.result.broadcast, cheapest.calls], ["signed", "across", false, ["quotes", "execute across"]]);
});

test("the bridge runner refuses a source chain with no RPC before it builds a transaction", async () => {
  const config = loadConfig({ ...ENV, RPC_URL_8453: "" });
  const signer = { backend: "keystore", evmAddress: () => OWN, solanaAddress: () => null } as never;
  const runner = bridgeRunner({ config, signer, journal: spendJournal(null, { dailyUsdCap: 50 }, () => "d"), secrets: [], recordTx: async () => undefined });
  const route = { source: { chainKey: "base", address: OWN }, destination: { chainKey: "arbitrum", address: OWN }, sell: { symbol: "USDC", address: OWN, decimals: 6 }, buy: { symbol: "USDC", address: OWN, decimals: 6 }, amount: "1", amountInUsd: 1 };
  const result = await runner.execute({ idempotencyKey: "b1", route, provider: "lifi" });
  assert.equal(result.status, "skipped");
  assert.match(result.status === "skipped" ? result.reason : "", /RPC/);
});

const mcp = { executorUrl: "http://127.0.0.1:1", executorAuthToken: null };
const args = { fromChainKey: "base", destination: { chainKey: "arbitrum", address: OWN }, asset: "USDC", amount: "10000000" };

test("the mcp bridge tool sends mode live to whale-signer and keeps dry_run a route plan", async () => {
  const sent: LocalSend[] = [];
  const localSend = async (item: LocalSend) => (sent.push(item), { kind: "bridge" }) as never;
  await callTool({ ...mcp, localSend }, "bridge", { ...args, mode: "live", idempotencyKey: "b1" });
  assert.deepEqual(sent, [command()]);
  await assert.rejects(callTool({ ...mcp, localSend }, "bridge", { ...args, mode: "live" }));
  assert.equal(sent.length, 1);
  const planned: WalletCommand[] = [];
  const runCommand = (async (item: WalletCommand) => (planned.push(item), { kind: "bridge" })) as never;
  await callTool({ ...mcp, localSend, runCommand }, "bridge", { ...args, mode: "dry_run", idempotencyKey: "b2" });
  assert.deepEqual(planned, [{ kind: "bridge", ...args }]);
  assert.equal(sent.length, 1);
});

test("the mcp bridge tool skips mode live without whale-signer", async () => {
  const result = await callTool(mcp, "bridge", { ...args, mode: "live", idempotencyKey: "b1" });
  assert.deepEqual(result, { kind: "bridge", status: "skipped", reason: "a live bridge needs whale-signer. set WHALE_SIGNER_KEYSTORE and run whale-signer serve" });
});

test("local bridges require a price for destination gas and refuse unbound quotes", async () => {
  const config = loadConfig(ENV);
  const { calls, runner } = spyRunner([{ ...quote("lifi", 0), executable: false }]);
  const env = { config, owner: OWN, tierFor: undefined, jobs: [], runner };
  const request = command({ toAsset: "ETH" });
  const unavailable = await liveBridge({ ...env, priceOf: () => NaN }, request);
  assert.match(unavailable.reason, /no USD price for ETH/);
  assert.deepEqual(calls, []);
  const unbound = await liveBridge({ ...env, priceOf: () => 1 }, request);
  assert.equal(unbound.status, "skipped");
  assert.deepEqual(calls, ["quotes"]);
});

test("native ETH uses its independent price for the reservation and per-transaction cap", async () => {
  const config = loadConfig(ENV);
  const { calls, runner } = spyRunner([]);
  const request = command({ asset: "ETH", amount: (10n ** 18n).toString() });
  const env = { config, owner: OWN, tierFor: undefined, jobs: [], runner };
  const reservedUsd = Number(CAPS.MAX_USD_PER_TRADE);
  const underReserved = await liveBridge({ ...env, reservedUsd: reservedUsd / 2, priceOf: () => reservedUsd }, request);
  assert.match(underReserved.reason, /exceeds the reservation/);
  const overCap = await liveBridge({ ...env, priceOf: () => reservedUsd * 2 }, request);
  assert.match(overCap.reason, /bridge cap/);
  assert.deepEqual(calls, []);
});

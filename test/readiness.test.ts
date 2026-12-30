import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SETTLERS } from "./fixtures.js";
import { runCaps } from "../src/caps-command.js";
import { createHandler, TOOLS } from "../src/mcp-server.js";
import { readiness, type ReadinessReaders } from "../src/readiness-facts.js";
import { parseReadiness, SIGNER_UNREADABLE, type Readiness, type ReportedBlocker } from "../src/readiness.js";
import { bridgeSpenders } from "../src/signing-policy/bridge-terms.js";
import { spendDay } from "../src/spend.js";

const EVM = `0x${"11".repeat(20)}`;
const SOLANA = "11111111111111111111111111111111";
const OWNER = `0x${"22".repeat(20)}`;
const STRANGER = `0x${"33".repeat(20)}`;
const ROUTER = `0x${"44".repeat(20)}`;
const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const USDC = { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 };
const TOKEN = `token-SECRET-${"t".repeat(40)}`;
const CIPHERTEXT = "ciphertext-SECRET-0123456789abcdef";
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

const TRANSFER = { operation: "transfer", chainKey: "base", asset: USDC, amount: "5000000", to: OWNER };
const swapSettings = { ZEROX_API_KEY: "zeroex-key", ZEROX_SETTLER_ALLOWLIST_JSON: SETTLERS, KYBERSWAP_CLIENT_ID: "rocket-trader" };
const SWAP = { operation: "swap", chainKey: "base", asset: USDC, amount: "5000000" };
const BRIDGE = { operation: "bridge", chainKey: "base", toChainKey: "arbitrum", asset: USDC, amount: "5000000", to: OWNER };

const realFetch = globalThis.fetch;
const fetchCalls: string[] = [];
beforeEach(() => {
  fetchCalls.length = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls.push(String(input instanceof Request ? input.url : input));
    throw new Error("a readiness test with injected readers made a network call");
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  assert.deepEqual(fetchCalls, []);
});

type Wallet = { dir: string; keystore: string; env: NodeJS.ProcessEnv };

function wallet(t: TestContext, extra: NodeJS.ProcessEnv = {}): Wallet {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-ready-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keystore = path.join(dir, "signer.json");
  writeFileSync(keystore, JSON.stringify({ evmAddress: EVM, solanaAddress: SOLANA, crypto: { ciphertext: CIPHERTEXT } }));
  writeFileSync(path.join(dir, "signer.token"), TOKEN);
  const env = { ...swapSettings, WHALE_SIGNER_KEYSTORE: keystore, WHALE_CAPS_FILE: path.join(dir, "caps.json"), OWNER_WITHDRAW_ADDRESSES: OWNER, WHALE_BROADCAST: "true", RPC_URL_8453: "http://rpc.invalid", ...extra };
  return { dir, keystore, env };
}

type Book = { balance?: bigint; native?: bigint; allowance?: bigint; price?: number | null };

function readers(book: Book = {}): ReadinessReaders {
  return {
    balance: async (_chainKey, token) => (token.toLowerCase() === NATIVE ? (book.native ?? 10n ** 18n) : (book.balance ?? 10n ** 12n)),
    allowance: async () => book.allowance ?? 10n ** 30n,
    decimals: async () => 6,
    prices: async () => () => (book.price === undefined ? 1 : book.price),
  };
}

const check = (env: NodeJS.ProcessEnv, raw: unknown, book?: Book) => readiness(env, parseReadiness(raw), readers(book));

function only<T extends ReportedBlocker["type"]>(result: Readiness, type: T): Extract<ReportedBlocker, { type: T }> {
  const found = result.blockers.filter((blocker): blocker is Extract<ReportedBlocker, { type: T }> => blocker.type === type);
  assert.equal(found.length, 1, `${type} in ${JSON.stringify(result.blockers)}`);
  return found[0] as Extract<ReportedBlocker, { type: T }>;
}

const types = (result: Readiness) => result.blockers.map((blocker) => blocker.type);

test("with nothing wrong a swap, a transfer and a bridge are ready with no blockers", async (t) => {
  const { env } = wallet(t, { RPC_URL_42161: "http://rpc.invalid", ROUTER_ALLOWLIST_JSON: JSON.stringify({ 8453: [ROUTER] }) });
  for (const request of [SWAP, TRANSFER, BRIDGE]) assert.deepEqual(await check(env, request), { ready: true, blockers: [] }, request.operation);
});

test("missing swap settings block only live swap readiness", async (t) => {
  const { env } = wallet(t, { RPC_URL_42161: "http://rpc.invalid", ROUTER_ALLOWLIST_JSON: JSON.stringify({ 8453: [ROUTER] }) });
  for (const missing of Object.keys(swapSettings)) {
    const incomplete = { ...env, [missing]: "" };
    const result = await check(incomplete, SWAP);
    assert.equal(result.ready, false);
    assert.ok(only(result, "swap_unavailable").nextAction.includes(missing));
    for (const request of [TRANSFER, BRIDGE]) assert.deepEqual(await check(incomplete, request), { ready: true, blockers: [] });
  }
});

test("broadcast_off alone is informational and leaves the operation ready", async (t) => {
  const { env } = wallet(t, { WHALE_BROADCAST: undefined });
  const result = await check(env, TRANSFER);
  assert.equal(result.ready, true);
  assert.deepEqual(types(result), ["broadcast_off"]);
  const blocker = only(result, "broadcast_off");
  assert.equal(blocker.severity, "info");
  assert.match(blocker.nextAction, /set(s)? WHALE_BROADCAST=true/);
});

test("no_signer when WHALE_SIGNER_KEYSTORE is unset, and no wallet check runs", async (t) => {
  const { env } = wallet(t, { WHALE_SIGNER_KEYSTORE: undefined });
  const result = await check(env, TRANSFER, { balance: 0n, native: 0n });
  assert.equal(result.ready, false);
  assert.deepEqual(types(result), ["no_signer"]);
  assert.equal(only(result, "no_signer").severity, "blocking");
  assert.match(only(result, "no_signer").nextAction, /WHALE_SIGNER_KEYSTORE/);
});

test("signer_unreachable when the keystore or its token cannot be read, with a fixed reason that leaks nothing", async (t) => {
  const missingToken = wallet(t);
  rmSync(path.join(missingToken.dir, "signer.token"));
  const garbled = wallet(t);
  writeFileSync(garbled.keystore, `${CIPHERTEXT}{`);
  for (const { env, keystore, dir } of [missingToken, garbled]) {
    const result = await check(env, TRANSFER);
    assert.equal(result.ready, false);
    const blocker = only(result, "signer_unreachable");
    assert.equal(blocker.reason, SIGNER_UNREADABLE);
    assert.match(blocker.nextAction, /WHALE_SIGNER_KEYSTORE/);
    const text = JSON.stringify(result);
    for (const secret of [TOKEN, CIPHERTEXT, keystore, dir]) assert.ok(!text.includes(secret), secret);
  }
});

test("insufficient_funds names the shortfall and the wallet to fund", async (t) => {
  const { env } = wallet(t);
  const result = await check(env, TRANSFER, { balance: 1_000_000n });
  assert.equal(result.ready, false);
  assert.deepEqual(types(result), ["insufficient_funds"]);
  const blocker = only(result, "insufficient_funds");
  assert.deepEqual({ ...blocker }, { type: "insufficient_funds", severity: "blocking", chainKey: "base", wallet: EVM, symbol: "USDC", decimals: 6, balance: "1000000", needed: "5000000", nextAction: `send 4 USDC to ${EVM} on base, or lower the amount` });
});

test("insufficient_gas when the native balance would fall under the chain's reserve", async (t) => {
  const { env } = wallet(t);
  const token = await check(env, TRANSFER, { native: 0n });
  assert.deepEqual(types(token), ["insufficient_gas"]);
  assert.equal(only(token, "insufficient_gas").nextAction, `send 0.001 ETH to ${EVM} on base so the wallet keeps its gas reserve`);
  const ether = { ...TRANSFER, asset: { address: NATIVE, symbol: "ETH", decimals: 18 }, amount: "1000000000000000000" };
  const native = await check(env, ether, { native: 1_000_500_000_000_000_000n });
  assert.deepEqual(types(native), ["insufficient_gas"]);
  assert.equal(only(native, "insufficient_gas").nextAction, `send 0.0005 ETH to ${EVM} on base so the wallet keeps its gas reserve`);
  assert.deepEqual(types(await check(env, ether, { native: 10n ** 17n })), ["insufficient_funds"]);
});

test("cap_exceeded names the cap, its limit, and the layer that set it", async (t) => {
  const saved = wallet(t);
  runCaps(saved.env, { action: "set", chain: null, values: { perTx: 3 } });
  const fromFile = only(await check(saved.env, TRANSFER), "cap_exceeded");
  assert.deepEqual([fromFile.cap, fromFile.chainKey, fromFile.limitUsd, fromFile.layer, fromFile.usd], ["perTx", null, 3, "whale caps", 5]);
  assert.equal(fromFile.nextAction, "lower the amount to 3 USD or less, or ask the user to raise it with whale caps set --per-tx <usd>");

  const env = only(await check({ ...wallet(t).env, MAX_USD_PER_TRADE: "4" }, TRANSFER), "cap_exceeded");
  assert.equal(env.layer, "env");
  assert.match(env.nextAction, /raise MAX_USD_PER_TRADE and restart Whale/);
  const both = only(await check({ ...saved.env, MAX_USD_PER_TRADE: "10" }, TRANSFER), "cap_exceeded");
  assert.deepEqual([both.layer, both.limitUsd], ["env and whale caps", 3]);

  const daily = wallet(t);
  runCaps(daily.env, { action: "set", chain: "base", values: { daily: 8 } });
  const row = { usd: 5, day: spendDay(new Date(), "UTC"), status: "committed", strategyId: "listing", chainKey: "base" };
  writeFileSync(path.join(daily.dir, "signer.spend.json"), JSON.stringify({ version: 1, rows: { earlier: row } }));
  const chainDaily = only(await check(daily.env, TRANSFER), "cap_exceeded");
  assert.deepEqual([chainDaily.cap, chainDaily.chainKey, chainDaily.headroomUsd, chainDaily.layer], ["daily", "base", 3, "whale caps"]);
  assert.equal(chainDaily.nextAction, "lower the amount to 3 USD or less, or ask the user to raise it with whale caps set --chain base --daily <usd>");
  assert.equal((await check(daily.env, { ...TRANSFER, amount: "3000000" })).ready, true);

  const bridge = only(await check({ ...wallet(t).env, RPC_URL_42161: "http://rpc.invalid", MAX_BRIDGE_USD: "2" }, BRIDGE), "cap_exceeded");
  assert.deepEqual([bridge.cap, bridge.layer, bridge.usd], ["bridgePerTx", "env", 5]);
});

test("destination_not_allowed when the destination is not in OWNER_WITHDRAW_ADDRESSES", async (t) => {
  const { env } = wallet(t, { RPC_URL_42161: "http://rpc.invalid" });
  const transfer = only(await check(env, { ...TRANSFER, to: STRANGER }), "destination_not_allowed");
  assert.deepEqual({ ...transfer }, { type: "destination_not_allowed", severity: "blocking", chainKey: "base", to: STRANGER, nextAction: `send to an address in OWNER_WITHDRAW_ADDRESSES, or ask the user to add ${STRANGER} to it and restart Whale` });
  const bridge = await check(env, { ...BRIDGE, to: STRANGER });
  assert.deepEqual(types(bridge), ["destination_not_allowed"]);
  assert.equal(only(bridge, "destination_not_allowed").chainKey, "arbitrum");
});

test("chain_disabled for a disabled chain, a chain not live, and a chain with no RPC", async (t) => {
  const cases: [NodeJS.ProcessEnv, string, RegExp][] = [
    [{ DISABLED_CHAINS: "base" }, "disabled", /add base to ENABLED_CHAINS, take it out of DISABLED_CHAINS/],
    [{ SUPPORT_TIERS: "base:dry_run" }, "not_live", /set base:live in SUPPORT_TIERS/],
    [{ RPC_URL_8453: undefined }, "no_rpc", /set RPC_URL_8453 to an RPC URL for base/],
  ];
  for (const [extra, cause, action] of cases) {
    const result = await check(wallet(t, extra).env, TRANSFER);
    assert.equal(result.ready, false);
    const blocker = only(result, "chain_disabled");
    assert.deepEqual([blocker.chainKey, blocker.cause], ["base", cause]);
    assert.match(blocker.nextAction, action);
  }
});

test("allowance_missing when no known spender may pull the amount, and a bridge with ALLOW_HOT_APPROVAL approves on its own", async (t) => {
  const { env } = wallet(t, { RPC_URL_42161: "http://rpc.invalid", ROUTER_ALLOWLIST_JSON: JSON.stringify({ 8453: [ROUTER] }) });
  const swap = only(await check(env, SWAP, { allowance: 4_999_999n }), "allowance_missing");
  assert.deepEqual({ ...swap, nextAction: undefined }, { type: "allowance_missing", severity: "blocking", operation: "swap", chainKey: "base", token: USDC.address, symbol: "USDC", spenders: [ROUTER], needed: "5000000", nextAction: undefined });
  assert.match(swap.nextAction, /Whale sends no approval for a swap/);
  assert.deepEqual(await check(env, SWAP, { allowance: 5_000_000n }), { ready: true, blockers: [] });
  const bridge = only(await check(env, BRIDGE, { allowance: 0n }), "allowance_missing");
  assert.deepEqual(bridge.spenders, bridgeSpenders(8453));
  assert.match(bridge.nextAction, /ALLOW_HOT_APPROVAL=true/);
  assert.deepEqual(await check({ ...env, ALLOW_HOT_APPROVAL: "true" }, BRIDGE, { allowance: 0n }), { ready: true, blockers: [] });
  assert.deepEqual(await check(env, TRANSFER, { allowance: 0n }), { ready: true, blockers: [] });
});

test("price_unavailable when the asset has no USD price, so no cap can be checked", async (t) => {
  const { env } = wallet(t, { MAX_USD_PER_TRADE: "1" });
  const result = await check(env, TRANSFER, { price: null });
  assert.equal(result.ready, false);
  assert.deepEqual(types(result), ["price_unavailable"]);
  assert.match(only(result, "price_unavailable").nextAction, /no USD price for USDC/);
});

test("the readiness output holds no token, keystore path, or keystore content", async (t) => {
  const { env, keystore, dir } = wallet(t, { MAX_USD_PER_TRADE: "1", DISABLED_CHAINS: "base", WHALE_BROADCAST: undefined });
  const result = await check(env, { ...TRANSFER, to: STRANGER }, { balance: 0n, native: 0n });
  assert.ok(result.blockers.length >= 5);
  const text = JSON.stringify(result);
  for (const secret of [TOKEN, CIPHERTEXT, keystore, dir, "signer.token", "signer.spend.json"]) assert.ok(!text.includes(secret), secret);
});

const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;
const READS: Record<string, (data: string) => string | undefined> = {
  eth_chainId: () => "0x2105",
  eth_getBalance: () => "0xde0b6b3a7640000",
  eth_call: (data) => ({ "0x313ce567": word(6n), "0x70a08231": word(10_000_000n), "0xdd62ed3e": word(10_000_000n) })[data.slice(0, 10)],
};

test("through MCP the ready tool reads RPC and prices, writes nothing, and never takes the whale-signer port", async (t) => {
  assert.ok(TOOLS.some((tool) => tool.name === "ready"));
  let connections = 0;
  const port = createServer((socket) => (connections++, socket.destroy()));
  await new Promise<void>((resolve) => port.listen(0, "127.0.0.1", resolve));
  t.after(() => port.close());
  const { env, keystore } = wallet(t, { WHALE_SIGNER_PORT: String((port.address() as AddressInfo).port), COINGECKO_API_BASE: "http://prices.test", ROUTER_ALLOWLIST_JSON: JSON.stringify({ 8453: [ROUTER] }) });
  const methods: string[] = [];
  const refused: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host === "prices.test") {
      if ((init?.method ?? "GET") !== "GET") refused.push(`${init?.method} ${url.pathname}`);
      return Response.json({ [url.searchParams.get("contract_addresses") ?? ""]: { usd: 1 } });
    }
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params?: [{ data?: string }] };
    methods.push(body.method);
    const result = READS[body.method]?.(body.params?.[0]?.data ?? "");
    if (result === undefined) refused.push(body.method);
    return Response.json(result === undefined ? { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "not a read" } } : { jsonrpc: "2.0", id: body.id, result });
  }) as typeof fetch;
  const handle = createHandler({ executorUrl: "http://executor.invalid", executorAuthToken: null, env });
  const reply = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ready", arguments: SWAP } })) as { result: { isError?: boolean; content: { text: string }[] } };
  const text = reply.result.content[0]?.text ?? "";
  assert.equal(reply.result.isError, undefined, text);
  assert.deepEqual(JSON.parse(text), { ready: true, blockers: [] });
  assert.deepEqual(refused, []);
  assert.ok(methods.includes("eth_getBalance") && methods.includes("eth_call"), methods.join(","));
  assert.equal(connections, 0);
  for (const secret of [TOKEN, CIPHERTEXT, keystore]) assert.ok(!text.includes(secret), secret);
});

test("the CLI ready command prints the same verdict and exits 1 on a bad request", async (t) => {
  const prices = createHttpServer((_request, response) => response.end(JSON.stringify({ ethereum: { usd: 3000 } })));
  await new Promise<void>((resolve) => prices.listen(0, "127.0.0.1", resolve));
  t.after(() => prices.close());
  const env = { PATH: process.env.PATH, COINGECKO_API_BASE: `http://127.0.0.1:${(prices.address() as AddressInfo).port}`, RPC_URL_8453: "http://127.0.0.1:9", OWNER_WITHDRAW_ADDRESSES: OWNER };
  const run = (args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [CLI, "ready", ...args], { env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  const args = ["--operation", "transfer", "--chain", "base", "--asset-address", NATIVE, "--asset-symbol", "ETH", "--amount", "1000000000000000", "--to", OWNER];
  const ok = await run(args);
  assert.equal(ok.status, 0, ok.stderr);
  const result = JSON.parse(ok.stdout) as Readiness;
  assert.deepEqual([result.ready, types(result)], [false, ["no_signer", "broadcast_off"]]);
  const bad = await run(args.slice(0, -2));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^whale ready: to: a transfer needs to\. usage: ready --operation/);
});

test("bridge readiness names a missing destination gas price", async (t) => {
  const { env } = wallet(t);
  const request = { ...BRIDGE, toAsset: "ETH" };
  const blocked = await check(env, request, { price: null });
  assert.equal(only(blocked, "price_unavailable").symbol, request.toAsset);
  assert.equal((await check(env, request)).ready, true);
});

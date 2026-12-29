import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type pg from "pg";
import { run, type Asset, type CommandDeps } from "../src/commands.js";
import { registerHostedRoutes } from "../src/executor-server/hosted.js";
import { audit } from "../src/gateway/accounts.js";
import { createAgent } from "../src/gateway/agents.js";
import { buildGateway } from "../src/gateway/app.js";
import type { ExecutorClient } from "../src/gateway/executor-client.js";
import { expectedPolicies, type DelegationConfig, type SubOrgState, type TurnkeyParent } from "../src/gateway/turnkey.js";
import { DEFAULT_EVM_FEE_LIMITS } from "../src/chains.js";
import { createWallet } from "../src/gateway/wallets.js";
import { hostedRequestSchema, type HostedRequest } from "../src/hosted-commands.js";
import { buildApp } from "../src/http.js";
import { closeSpendPools } from "../src/spend.js";
import { gatewayConfig, ORIGIN, signedInAccount } from "./gateway-fixtures.js";
import { migratedSchema, TEST_DATABASE_URL } from "./pg-schema.js";
import { softAuthenticator } from "./webauthn-fixtures.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const OWN = "0x9999999999999999999999999999999999999999";
const COLD = "0x2222222222222222222222222222222222222222";

function countQueries(pool: pg.Pool) {
  const counts = { queries: 0, lookups: 0 };
  const query = pool.query.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
    counts.queries += 1;
    if (String(args[0]).includes("FROM agent_credentials")) counts.lookups += 1;
    return query(...args);
  };
  return counts;
}

const randomKey = () => `whale_${randomBytes(6).toString("hex")}_${randomBytes(32).toString("base64url").slice(0, 43)}`;

async function harness(options: { live?: ExecutorClient["live"]; turnkey?: TurnkeyParent; delegation?: DelegationConfig; approvalAboveUsd?: number | null; execute?: ExecutorClient["run"] } = {}) {
  const { pool, drop } = await migratedSchema();
  const sent: HostedRequest[] = [];
  const journal = new Map<string, unknown>();
  const executor: ExecutorClient = {
    live: options.live,
    report: async (lookup) => {
      const value = journal.get(lookup.idempotencyKey);
      return value === undefined ? { state: "not_started" as const } : { state: "executed" as const, value };
    },
    run: async (request) => {
      sent.push(request);
      if (options.execute) return options.execute(request);
      const value = { kind: "swap", status: "sent", quote: { buyAmount: "42" } };
      if ("idempotencyKey" in request.command) journal.set(request.command.idempotencyKey, value);
      return value;
    },
  };
  const app = await buildGateway({ config: gatewayConfig(), pool, logger: false, keys: { key: async () => null }, executor, turnkey: options.turnkey ?? null, delegation: options.delegation ?? null });
  const user = await signedInAccount(pool);
  const { accountId } = user;
  const created = await createWallet(pool, accountId, { label: "main", level: "enclave" });
  const walletId = "walletId" in created ? created.walletId : "";
  await pool.query("INSERT INTO wallet_addresses (wallet_id, family, address) VALUES ($1, 'evm', $2)", [walletId, OWN]);
  const policy = await pool.query("SELECT document FROM policies WHERE wallet_id = $1", [walletId]);
  const document = {
    ...policy.rows[0].document,
    actions: ["swap", "transfer"],
    destinations: [{ family: "evm", address: COLD, label: "cold" }],
    approvalAboveUsd: options.approvalAboveUsd === undefined ? null : options.approvalAboveUsd,
  };
  await pool.query("UPDATE policies SET document = $2 WHERE wallet_id = $1", [walletId, JSON.stringify(document)]);
  const agent = await createAgent(pool, { accountId, walletId, name: "bot", limits: { chains: ["base"], actions: ["swap", "transfer"], maxTxUsd: 20, dailyUsd: 40 } });
  if ("refused" in agent) throw new Error(agent.refused);
  const { apiKey, agentId } = agent;
  const rpc = (body: unknown, headers: Record<string, string> = {}, remoteAddress = "127.0.0.1") =>
    app.inject({ method: "POST", url: "/mcp", remoteAddress, headers: { authorization: `Bearer ${apiKey}`, accept: "application/json, text/event-stream", ...headers }, payload: body as Record<string, unknown> });
  const call = async (name: string, args: Record<string, unknown>) => (await rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } })).json().result;
  return { app, pool, user, sent, rpc, call, agentId, accountId, walletId, apiKey, drop: async () => (await app.close(), await drop()) };
}

test("MCP over HTTP authenticates the agent, negotiates the version, and refuses foreign origins", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, rpc, apiKey, drop } = await harness();
  try {
    const anonymous = await app.inject({ method: "POST", url: "/mcp", payload: { jsonrpc: "2.0", id: 1, method: "ping" } });
    assert.equal(anonymous.statusCode, 401);
    assert.match(String(anonymous.headers["www-authenticate"]), /^Bearer resource_metadata="https:\/\/whale\.example\/\.well-known\/oauth-protected-resource\/mcp"$/);
    const forged = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer whale_000000000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    assert.match(String(forged.headers["www-authenticate"]), /error="invalid_token"/);
    assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example" })).statusCode, 403);
    assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: ORIGIN })).statusCode, 200);
    assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { "mcp-protocol-version": "1999-01-01" })).statusCode, 400);
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    assert.equal(init.json().result.protocolVersion, "2025-06-18");
    const unknown = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2030-01-01" } });
    assert.equal(unknown.json().result.protocolVersion, "2026-07-28");
    assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).statusCode, 202);
    assert.equal((await rpc([{ jsonrpc: "2.0", id: 1, method: "ping" }])).statusCode, 400);
    for (const payload of ["{\"jsonrpc\": \"2.0\", \"id\": 1,", ""]) {
      const garbled = await app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" }, payload });
      assert.equal(garbled.statusCode, 400);
      assert.deepEqual(garbled.json(), { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    assert.equal((await rpc({ jsonrpc: "2.0", id: 2, method: "resources/list" })).json().error.code, -32601);
    const tools = (await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" })).json().result.tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(tools, ["wallet_status", "deposit_address", "balance", "quote", "swap", "transfer", "bridge", "network_costs", "x402_quote", "pending_requests", "cancel_request", "set_limits", "verify_tx", "portfolio", "perp_positions", "binance_perp"]);
    assert.equal((await app.inject({ method: "GET", url: "/mcp" })).statusCode, 405);
  } finally {
    await drop();
  }
});

test("hosted paper swaps match local fills and skips, while previews never return fills", { skip: !TEST_DATABASE_URL }, async () => {
  const deps: CommandDeps = {
    swapLimits: { enabledChainKeys: new Set(["base"]), maxSlippageBps: 300, executionReserveBps: 0 },
    paperSell: async () => ({ decimals: 6, price: 1 }),
    quote: async () => ({ planId: "route", kind: "aggregator", hops: ["USDC->WETH"], priceImpactPct: 0.1, feeUsd: 0, buyAmount: "20000", provider: "0x", signable: true, chainKey: "base" }),
  };
  const token = randomKey();
  const executor = await buildApp({ authTokens: [randomKey()], logger: false });
  registerHostedRoutes(executor, { token, databaseUrl: TEST_DATABASE_URL, depsFor: async () => deps });
  const { call, sent, drop } = await harness({
    execute: async (payload) => {
      const response = await executor.inject({ method: "POST", url: "/hosted/commands", headers: { authorization: `Bearer ${token}` }, payload });
      assert.equal(response.statusCode, 200);
      return response.json();
    },
  });
  try {
    const asset = (address: string): Asset => ({ chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address, symbol: "?", decimals: null });
    const args = { chain: "base", sellToken: USDC, buyToken: WETH, sellAmount: "1000000", slippageBps: 50, idempotencyKey: "swap-paper" };
    for (const [name, input] of [["swap", { ...args, mode: "live" }], ["transfer", { mode: "paper" }], ["bridge", { broadcast: true }]] as const) {
      const denied = await call(name, input);
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /unsupported/i);
    }
    assert.equal(sent.length, 0);
    const paper = { mode: "paper" as const, sellAmount: args.sellAmount, slippageBps: args.slippageBps, idempotencyKey: args.idempotencyKey };
    const sell = { ...asset(USDC), symbol: "USDC", decimals: 6 };
    const buy = { ...asset(WETH), symbol: "WETH", decimals: 18 };
    for (const [notionalUsd, status] of [[1, "paper_fill"], [2, "skipped"]] as const) {
      const input = { ...paper, sell, buy, notionalUsd };
      const local = await run({ kind: "swap", ...input }, deps);
      assert.equal("status" in local && local.status, status);
      const hosted = await call("swap", input);
      assert.equal(hosted.isError, false);
      assert.deepEqual(JSON.parse(hosted.content[0].text), local);
    }
    const flat = await call("swap", { ...args, mode: "paper" });
    assert.equal(flat.isError, false);
    assert.deepEqual(JSON.parse(flat.content[0].text), await run({ kind: "swap", sell: asset(USDC), buy: asset(WETH), ...paper }, deps));
    const preview = JSON.parse((await call("swap", args)).content[0].text);
    assert.equal(preview.status, "would_swap");
    assert.equal("fill" in preview, false);
    const explicit = await call("swap", { ...args, mode: "dry_run" });
    assert.deepEqual(JSON.parse(explicit.content[0].text), preview);
  } finally {
    await drop();
    await executor.close();
    await closeSpendPools();
  }
});

test("hosted tools stay inside the agent's limits and the wallet policy before reaching the executor", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, sent, call, rpc, app, agentId, accountId, drop } = await harness();
  try {
    const status = JSON.parse((await call("wallet_status", {})).content[0].text);
    assert.equal(status.mode, "dry_run");
    assert.deepEqual(status.supportedModes, { swap: ["dry_run", "paper"], transfer: ["dry_run"], bridge: ["dry_run"], binance_perp: ["dry_run", "paper"] });
    assert.deepEqual(status.limits.chains, ["base"]);
    assert.equal(JSON.parse((await call("deposit_address", { chain: "base" })).content[0].text).address, OWN);

    const swap = await call("swap", { chain: "base", sellToken: USDC, buyToken: WETH, sellAmount: "1000000", idempotencyKey: "swap-0001" });
    assert.equal(swap.isError, false);
    assert.equal(sent[0]?.command.kind, "swap");
    assert.equal(sent[0]?.accountId, accountId);
    assert.equal(sent[0]?.command.kind === "swap" && sent[0].command.taker, OWN);
    assert.equal(sent[0]?.command.kind === "swap" && sent[0].command.slippageBps, 50);

    const denials: [string, Record<string, unknown>, RegExp][] = [
      ["quote", { chain: "arbitrum", sellToken: USDC, buyToken: WETH, sellAmount: "1" }, /outside this agent's chains/],
      ["quote", { chain: "base", sellToken: USDC, buyToken: WETH, sellAmount: "1", slippageBps: 500 }, /slippage/],
      ["transfer", { chain: "base", token: USDC, to: WETH, amount: "1", idempotencyKey: "xfer-0001" }, /destination list/],
      ["swap", { chain: "base", sellToken: USDC, buyToken: WETH, sellAmount: "1" }, /idempotencyKey/],
      ["balance", { chain: "solana" }, /no address on that chain/],
      ["teleport", {}, /unknown tool/],
    ];
    for (const [name, args, reason] of denials) {
      const result = await call(name, args);
      assert.equal(result.isError, true, name);
      assert.match(result.content[0].text, reason);
    }
    assert.equal(sent.length, 1);
    const transfer = await call("transfer", { chain: "base", token: USDC, to: COLD.toUpperCase().replace("0X", "0x"), amount: "1", idempotencyKey: "xfer-0002" });
    assert.equal(transfer.isError, false);
    assert.equal(sent.length, 2);

    const actions = await pool.query("SELECT action, detail->>'tool' AS tool FROM audit_events WHERE actor = 'agent' ORDER BY id");
    assert.deepEqual(actions.rows.map((row) => row.action), ["mcp.swap_planned", "mcp.denied", "mcp.denied", "mcp.denied", "mcp.transfer_planned"]);

    await pool.query("UPDATE agents SET revoked_at = now() WHERE id = $1", [agentId]);
    assert.equal((await rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" })).statusCode, 401);
    void app;
  } finally {
    await drop();
  }
});

test("wallet_status reports the USD left today under the tighter of the agent's and the wallet's daily caps", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, call, agentId, accountId, drop } = await harness();
  try {
    const remaining = async () => JSON.parse((await call("wallet_status", {})).content[0].text).remainingTodayUsd;
    assert.equal(await remaining(), 40);

    const walletId = (await pool.query("SELECT wallet_id FROM agents WHERE id = $1", [agentId])).rows[0].wallet_id;
    const other = await createAgent(pool, { accountId, walletId, name: "other", limits: { chains: ["base"], actions: ["swap"], maxTxUsd: 50, dailyUsd: 100 } });
    if ("refused" in other) throw new Error(other.refused);
    const day = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    let key = 0;
    const spend = (agent: string, usd: number, state: string, on = day) =>
      pool.query("INSERT INTO agent_spends (agent_id, idempotency_key, binding, account_id, wallet_id, usd, day, state) VALUES ($1, $2, 'b', $3, $4, $5, $6::date, $7)", [agent, `spend-${(key += 1)}`, accountId, walletId, usd, on, state]);

    await spend(agentId, 12.5, "reserved");
    await spend(agentId, 10, "committed");
    await spend(agentId, 15, "released");
    await spend(agentId, 30, "committed", yesterday);
    assert.equal(await remaining(), 17.5);

    await spend(other.agentId, 70, "committed");
    assert.equal(await remaining(), 7.5);

    await spend(other.agentId, 20, "reserved");
    assert.equal(await remaining(), 0);
  } finally {
    await drop();
  }
});

test("/mcp throttles one IP that rotates random keys and one agent that rotates IPs", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, rpc, drop } = await harness();
  try {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const rotatingKeys: number[] = [];
    for (let index = 0; index < 130; index += 1) {
      const response = await app.inject({ method: "POST", url: "/mcp", remoteAddress: "203.0.113.7", headers: { authorization: `Bearer ${randomKey()}` }, payload: ping });
      rotatingKeys.push(response.statusCode);
    }
    assert.deepEqual([...new Set(rotatingKeys.slice(0, 120))], [401]);
    assert.deepEqual([...new Set(rotatingKeys.slice(120))], [429]);

    const rotatingIps: number[] = [];
    for (let index = 0; index < 121; index += 1) rotatingIps.push((await rpc(ping, {}, `198.51.100.${index}`)).statusCode);
    assert.deepEqual([...new Set(rotatingIps.slice(0, 120))], [200]);
    assert.equal(rotatingIps[120], 429);
  } finally {
    await drop();
  }
});

test("/mcp gives every tenant behind one egress IP its own budget", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, rpc, drop } = await harness();
  try {
    const { accountId } = await signedInAccount(pool);
    const created = await createWallet(pool, accountId, { label: "other", level: "enclave" });
    const walletId = "walletId" in created ? created.walletId : "";
    const other = await createAgent(pool, { accountId, walletId, name: "other", limits: { chains: ["base"], actions: ["swap"], maxTxUsd: 20, dailyUsd: 40 } });
    if ("refused" in other) throw new Error(other.refused);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const first: number[] = [];
    for (let index = 0; index < 120; index += 1) first.push((await rpc(ping, {}, "34.1.2.3")).statusCode);
    assert.deepEqual([...new Set(first)], [200]);
    assert.equal((await rpc(ping, { authorization: `Bearer ${other.apiKey}` }, "34.1.2.3")).statusCode, 200);
  } finally {
    await drop();
  }
});

test("/mcp keeps serving a tenant already seen on an IP that a stranger floods with bad keys, but refuses a key never seen there", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, rpc, drop } = await harness();
  try {
    const { accountId } = await signedInAccount(pool);
    const created = await createWallet(pool, accountId, { label: "fresh", level: "enclave" });
    const walletId = "walletId" in created ? created.walletId : "";
    const fresh = await createAgent(pool, { accountId, walletId, name: "fresh", limits: { chains: ["base"], actions: ["swap"], maxTxUsd: 20, dailyUsd: 40 } });
    if ("refused" in fresh) throw new Error(fresh.refused);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    assert.equal((await rpc(ping, {}, "34.1.2.3")).statusCode, 200);
    for (let index = 0; index < 120; index += 1) {
      const bad = await app.inject({ method: "POST", url: "/mcp", remoteAddress: "34.1.2.3", headers: { authorization: `Bearer ${randomKey()}` }, payload: ping });
      assert.equal(bad.statusCode, 401);
    }
    assert.equal((await rpc(ping, { authorization: `Bearer ${randomKey()}` }, "34.1.2.3")).statusCode, 429);
    assert.equal((await rpc(ping, {}, "34.1.2.3")).statusCode, 200);
    assert.equal((await rpc(ping, { authorization: `Bearer ${fresh.apiKey}` }, "34.1.2.3")).statusCode, 429);
  } finally {
    await drop();
  }
});

test("/mcp runs at most one IP budget of credential lookups for a concurrent burst of bad keys", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, drop } = await harness();
  try {
    const counts = countQueries(pool);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const sources: ((index: number) => string)[] = [() => "203.0.113.9", (index) => `2001:db8:1:2::${index.toString(16)}`];
    for (const source of sources) {
      const before = counts.lookups;
      const burst = await Promise.all(Array.from({ length: 400 }, (_, index) => app.inject({ method: "POST", url: "/mcp", remoteAddress: source(index), headers: { authorization: `Bearer ${randomKey()}` }, payload: ping })));
      const statuses: Record<number, number> = {};
      for (const response of burst) statuses[response.statusCode] = (statuses[response.statusCode] ?? 0) + 1;
      assert.deepEqual(statuses, { 401: 120, 429: 280 });
      assert.equal(counts.lookups - before, 120);
    }
  } finally {
    await drop();
  }
});

test("/mcp refuses an agent past its limit without querying the database", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, rpc, drop } = await harness();
  try {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    for (let index = 0; index < 120; index += 1) assert.equal((await rpc(ping, {}, `198.51.100.${index}`)).statusCode, 200);
    const counts = countQueries(pool);
    const over = await rpc(ping, {}, "198.51.100.200");
    assert.equal(over.statusCode, 429);
    assert.equal(counts.queries, 0);
  } finally {
    await drop();
  }
});

test("sends above the threshold wait for a passkey approval of that exact command, and the cap still refuses", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, sent, call, drop } = await harness({ approvalAboveUsd: 10 });
  try {
    const authenticator = softAuthenticator({ rpId: "whale.example", origin: ORIGIN });
    const options = (await app.inject({ method: "POST", url: "/api/passkeys/options", headers: user.headers, payload: {} })).json();
    await app.inject({ method: "POST", url: "/api/passkeys", headers: user.headers, payload: { credential: authenticator.register(options.challenge), label: "Mac" } });
    const swap = { chain: "base", sellToken: USDC, buyToken: WETH, sellAmount: "15000000", idempotencyKey: "swap-big-1" };
    const asked = JSON.parse((await call("swap", swap)).content[0].text);
    assert.equal(asked.status, "approval_required");
    assert.equal(asked.estimateUsd, 15);
    assert.equal(JSON.parse((await call("swap", swap)).content[0].text).status, "approval_pending");
    const conflict = await call("swap", { ...swap, sellAmount: "1" });
    assert.equal(conflict.isError, true);

    const pending = (await app.inject({ method: "GET", url: "/api/approvals?status=pending", headers: user.headers })).json().approvals;
    assert.equal(pending.length, 1);
    const approval = pending[0];
    assert.equal((await app.inject({ method: "POST", url: `/api/approvals/${approval.id}/approve`, headers: user.headers, payload: {} })).statusCode, 428);
    const stepUp = (await app.inject({ method: "POST", url: "/api/passkeys/step-up", headers: user.headers, payload: { action: { kind: "approval.approve", approvalId: approval.id, command: approval.command } } })).json();
    const approved = await app.inject({ method: "POST", url: `/api/approvals/${approval.id}/approve`, headers: user.headers, payload: { assertion: authenticator.assert(stepUp.challenge) } });
    assert.deepEqual(approved.json(), { status: "approved" });

    const before = sent.length;
    const planned = await call("swap", swap);
    assert.equal(planned.isError, false);
    assert.equal(JSON.parse(planned.content[0].text).status, "sent");
    assert.equal(sent.length, before + 1);
    const reused = await call("swap", swap);
    assert.equal(reused.isError, false, reused.content[0].text);
    assert.equal(JSON.parse(reused.content[0].text).status, "sent", "a retry of the spent approval gets the stored answer");
    assert.equal(sent.length, before + 1, "an approval is spent once");

    const tooBig = await call("swap", { ...swap, sellAmount: "25000000", idempotencyKey: "swap-big-2" });
    assert.match(tooBig.content[0].text, /above this agent's 20\.00 USD per-transaction cap/);

    const transfer = JSON.parse((await call("transfer", { chain: "base", token: USDC, to: COLD, amount: "15000000", idempotencyKey: "xfer-1" })).content[0].text);
    assert.equal(transfer.status, "approval_required");
    const transferApproval = (await app.inject({ method: "GET", url: "/api/approvals?status=pending", headers: user.headers })).json().approvals.find((entry: { kind: string }) => entry.kind === "transfer");
    assert.deepEqual((await app.inject({ method: "POST", url: `/api/approvals/${transferApproval.id}/deny`, headers: user.headers, payload: {} })).json(), { status: "denied" });
    const refused = await call("transfer", { chain: "base", token: USDC, to: COLD, amount: "15000000", idempotencyKey: "xfer-1" });
    assert.match(refused.content[0].text, /denied/);

    const activity = (await app.inject({ method: "GET", url: "/api/activity", headers: user.headers })).json().events;
    assert.ok(activity.some((event: { action: string; agentName: string }) => event.action === "approval.approved"));
    assert.ok(activity.some((event: { action: string; agentName: string | null }) => event.action === "approval.requested" && event.agentName === "bot"));
    const older = (await app.inject({ method: "GET", url: `/api/activity?before=${activity[activity.length - 1].id}`, headers: user.headers })).json().events;
    assert.ok(older.every((event: { id: number }) => event.id < activity[activity.length - 1].id));
    const other = await signedInAccount(pool);
    assert.equal((await app.inject({ method: "POST", url: `/api/approvals/${approval.id}/deny`, headers: other.headers, payload: {} })).statusCode, 404);
    assert.deepEqual((await app.inject({ method: "GET", url: "/api/activity", headers: other.headers })).json().events, []);
  } finally {
    await drop();
  }
});

test("GET /api/activity filters by agent and by status inside the signed-in account", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, call, agentId, accountId, drop } = await harness();
  try {
    assert.equal((await call("quote", { chain: "arbitrum", sellToken: USDC, buyToken: WETH, sellAmount: "1" })).isError, true);
    assert.equal((await call("swap", { chain: "base", sellToken: USDC, buyToken: WETH, sellAmount: "1000000", idempotencyKey: "swap-0001" })).isError, false);
    const walletId = (await pool.query("SELECT wallet_id FROM agents WHERE id = $1", [agentId])).rows[0].wallet_id;
    const other = await createAgent(pool, { accountId, walletId, name: "other", limits: { chains: ["base"], actions: ["transfer"], maxTxUsd: 20, dailyUsd: 40 } });
    if ("refused" in other) throw new Error(other.refused);
    await audit(pool, { accountId, walletId, agentId: other.agentId, actor: "agent", action: "mcp.transfer_planned", detail: {} });

    type Row = { agentId: string | null; action: string; status: string | null };
    const events = async (query: string): Promise<Row[]> => (await app.inject({ method: "GET", url: `/api/activity${query}`, headers: user.headers })).json().events;
    const summary = (rows: Row[]) => rows.map((row) => `${row.agentId === agentId ? "bot" : row.agentId === other.agentId ? "other" : row.agentId}:${row.action}:${row.status}`);

    assert.deepEqual(summary(await events(`?agentId=${agentId}`)), [`bot:mcp.swap_planned:planned`, `bot:mcp.denied:refused`, `bot:agent.created:null`]);
    assert.deepEqual(summary(await events("?status=planned")), ["other:mcp.transfer_planned:planned", "bot:mcp.swap_planned:planned"]);
    assert.deepEqual(summary(await events(`?agentId=${other.agentId}&status=planned`)), ["other:mcp.transfer_planned:planned"]);
    assert.deepEqual(summary(await events(`?agentId=${other.agentId}&status=refused`)), []);
    for (const query of ["?status=sent", "?agentId=bot", `?agentId=${agentId}&status=`]) {
      assert.equal((await app.inject({ method: "GET", url: `/api/activity${query}`, headers: user.headers })).statusCode, 400, query);
    }
    const stranger = await signedInAccount(pool);
    assert.deepEqual((await app.inject({ method: "GET", url: `/api/activity?agentId=${agentId}`, headers: stranger.headers })).json().events, []);
  } finally {
    await drop();
  }
});

test("manual mode holds small requests and still refuses over-cap requests", { skip: !TEST_DATABASE_URL }, async () => {
  const { call, sent, drop } = await harness({ approvalAboveUsd: 0 });
  try {
    const swap = { chain: "base", sellToken: USDC, buyToken: WETH, sellAmount: "1000000", idempotencyKey: "manual-small" };
    assert.equal(JSON.parse((await call("swap", swap)).content[0].text).status, "approval_required");
    assert.equal(JSON.parse((await call("swap", swap)).content[0].text).status, "approval_pending");
    assert.equal((await call("swap", { ...swap, sellAmount: "25000000", idempotencyKey: "manual-large" })).isError, true);
    assert.equal(sent.length, 0);
  } finally {
    await drop();
  }
});

test("hosted bot tools authenticate, scope provider calls and audit without recording inputs", { skip: !TEST_DATABASE_URL }, async (t) => {
  const { pool, sent, rpc, call, walletId, agentId, drop } = await harness({
    execute: async (payload) => hostedRequestSchema.parse(payload).command,
  });
  t.after(drop);
  const verify = { chainKey: "base", tx: "0x" + "a".repeat(64) };
  const order = { action: "order", symbol: "SOLUSDT", side: "SELL", type: "MARKET", reduceOnly: false, newClientOrderId: "lee-open", notionalUsd: 250 };
  for (const name of ["verify_tx", "portfolio", "perp_positions", "binance_perp"]) {
    const request = { jsonrpc: "2.0", method: "tools/call", id: 1, params: { name, arguments: {} } };
    assert.equal((await rpc(request, { authorization: "Bearer invalid" })).statusCode, 401);
    assert.equal((await call(name, { walletId })).isError, true);
  }
  assert.equal((await call("verify_tx", { ...verify, chainKey: "ethereum" })).isError, true);
  assert.equal((await call("verify_tx", { ...verify, address: COLD })).isError, true);
  assert.equal((await call("perp_positions", {})).isError, true);
  assert.equal((await call("binance_perp", order)).isError, true);
  assert.equal(sent.length, 0);
  const value = async (name: string, args: Record<string, unknown>) => {
    const result = await call(name, args);
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  assert.deepEqual(await value("verify_tx", verify), { kind: "verify_tx", input: { ...verify, address: OWN } });
  assert.deepEqual(await value("portfolio", {}), { kind: "portfolio", accounts: [{ chainKey: "base", address: OWN }] });
  await pool.query("UPDATE agents SET limits = limits || $2::jsonb WHERE id = $1", [agentId, { chains: ["hyperevm"], actions: ["binance_perp"] }]);
  assert.equal((await call("portfolio", {})).isError, true);
  assert.equal((await call("binance_perp", order)).isError, true);
  await pool.query("UPDATE policies SET document = document || $2::jsonb WHERE wallet_id = $1", [walletId, { actions: ["binance_perp"] }]);
  assert.deepEqual(await value("perp_positions", {}), { kind: "perp_positions", address: OWN });
  assert.equal((await call("binance_perp", { ...order, mode: "live" })).isError, true);
  for (const mode of ["dry_run", "paper"]) {
    const result = await value("binance_perp", mode === "paper" ? { ...order, mode } : order);
    assert.partialDeepStrictEqual(result.input, { ...order, mode });
  }
  assert.ok(sent.every((entry) => entry.walletId === walletId && entry.agentId === agentId && !entry.issuedAt));
  const events = await pool.query("SELECT action, detail FROM audit_events WHERE agent_id = $1 AND action IN ('mcp.called', 'mcp.denied')", [agentId]);
  assert.equal(events.rows.filter((row) => row.action === "mcp.called").length, 5);
  assert.equal(events.rows.filter((row) => row.action === "mcp.denied").length, 11);
  assert.ok(events.rows.every((row) => Object.keys(row.detail).join() === "tool"));
});

test("unconfigured hosted providers skip through the executor without signing", { skip: !TEST_DATABASE_URL }, async (t) => {
  const token = randomKey();
  const executor = await buildApp({ authTokens: [randomKey()], logger: false });
  registerHostedRoutes(executor, { token });
  t.after(() => executor.close());
  const { pool, walletId, agentId, call, drop } = await harness({
    execute: async (payload) => {
      const response = await executor.inject({ method: "POST", url: "/hosted/commands", headers: { authorization: `Bearer ${token}` }, payload });
      assert.equal(response.statusCode, 200);
      return response.json();
    },
  });
  t.after(drop);
  await pool.query("DELETE FROM wallet_addresses WHERE wallet_id = $1", [walletId]);
  const scope = { chains: ["hyperevm"], actions: ["binance_perp"] };
  await pool.query("UPDATE agents SET limits = limits || $2::jsonb WHERE id = $1", [agentId, scope]);
  await pool.query("UPDATE policies SET document = document || $2::jsonb WHERE wallet_id = $1", [walletId, scope]);
  for (const name of ["perp_positions", "binance_perp"]) {
    const result = await call(name, name === "binance_perp" ? { action: "position_mode" } : {});
    assert.equal(result.isError, false);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.status, "skipped");
    assert.match(body.reason, /configured/);
  }
});

test("hosted live sends require executor readiness, matching delegation and fresh spend authorization", { skip: !TEST_DATABASE_URL }, async () => {
  let enabled = false;
  const delegateUserId = randomUUID();
  const owner = randomUUID();
  const solanaAddress = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const delegation = { delegatePublicKey: `02${"ab".repeat(32)}`, routers: { 8453: [WETH] }, maxValueWei: null, feeLimits: DEFAULT_EVM_FEE_LIMITS };
  const state: SubOrgState = {
    threshold: 1, rootUserIds: [owner], policies: [],
    users: [
      { userId: owner, userName: "owner", credentialIds: ["root"], apiPublicKeys: [] },
      { userId: delegateUserId, userName: "delegate", credentialIds: [], apiPublicKeys: [delegation.delegatePublicKey] },
    ],
  };
  const unused = async () => { throw new Error("unexpected Turnkey call"); };
  const turnkey = { readSubOrganization: async () => state, submitSubOrganization: unused, subOrganizationActivity: unused, findSubOrganizations: unused };
  const { call, sent, pool, accountId, walletId, drop } = await harness({ live: async () => enabled, turnkey, delegation, approvalAboveUsd: 15 });
  try {
    await pool.query("INSERT INTO passkeys (account_id, credential_id, public_key, label) VALUES ($1, 'root', 'key', 'test')", [accountId]);
    await pool.query("INSERT INTO wallet_addresses (wallet_id, family, address) VALUES ($1, 'solana', $2)", [walletId, solanaAddress]);
    await pool.query("UPDATE wallets SET live = true, status = 'active', turnkey_sub_org_id = id::text, turnkey_wallet_id = id::text, turnkey_owner_user_id = $2, turnkey_delegate_user_id = $3, root_credential_id = 'root' WHERE id = $1", [walletId, owner, delegateUserId]);
    const tokens = [USDC, WETH].map((address) => ({ chain: "base", address }));
    const policy = (await pool.query("UPDATE policies SET document = jsonb_set(document, '{tokenAllowlist}', $2) WHERE wallet_id = $1 RETURNING document", [walletId, JSON.stringify(tokens)])).rows[0].document;
    state.policies = expectedPolicies({ delegateUserId, walletId, solanaAddress, policy, config: delegation });
    const swap = { mode: "live", chain: "base", sellToken: USDC, buyToken: WETH, sellAmount: "15000000", idempotencyKey: "live-swap-1" };
    const status = async () => JSON.parse((await call("wallet_status", {})).content[0].text);
    assert.equal((await status()).live, false);
    assert.match((await call("swap", swap)).content[0].text, /disabled/);
    enabled = true;
    state.threshold = 2;
    assert.equal((await call("swap", swap)).isError, true);
    state.threshold = 1;
    assert.deepEqual((await status()).supportedModes.swap, ["dry_run", "paper", "live"]);
    assert.match((await call("swap", { ...swap, sellAmount: "21000000" })).content[0].text, /per-transaction cap/);
    assert.match((await call("swap", { ...swap, buyToken: COLD })).content[0].text, /token list/);
    const transfer = { mode: "live", chain: "base", token: USDC, to: WETH, amount: "1", idempotencyKey: "live-send-1" };
    assert.match((await call("transfer", transfer)).content[0].text, /destination list/);
    assert.equal(JSON.parse((await call("transfer", { ...transfer, to: COLD })).content[0].text).status, "approval_required");
    const above = { ...swap, sellAmount: "16000000", idempotencyKey: "live-approval" };
    const pending = JSON.parse((await call("swap", above)).content[0].text);
    assert.equal(pending.status, "approval_required");
    assert.match(pending.reason, /Approval can move funds/);
    assert.match((await call("swap", { ...above, mode: "dry_run" })).content[0].text, /different command/);
    assert.equal(sent.length, 0);
    assert.equal((await call("swap", swap)).isError, false);
    assert.equal((await call("swap", swap)).isError, false);
    assert.match((await call("swap", { ...swap, sellAmount: "1" })).content[0].text, /different command/);
    assert.equal((await call("swap", { ...swap, idempotencyKey: "live-swap-2" })).isError, false);
    assert.match((await call("swap", { ...swap, idempotencyKey: "live-swap-3" })).content[0].text, /daily cap/);
    assert.equal(sent.length, 2);
    assert.equal(sent[0]?.command.kind === "swap" && "mode" in sent[0].command && sent[0].command.mode, "live");
    assert.equal((await status()).remainingTodayUsd, 10);
  } finally {
    await drop();
  }
});

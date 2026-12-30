import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { PublicKey } from "@solana/web3.js";
import type { CommandDeps, WalletCommand } from "../src/commands.js";
import { QUOTE_ASSETS } from "../src/chains.js";
import { registerHostedRoutes } from "../src/executor-server/hosted.js";
import { createAgent } from "../src/gateway/agents.js";
import { buildGateway } from "../src/gateway/app.js";
import { executorClient, type ExecutorClient } from "../src/gateway/executor-client.js";
import { createWallet } from "../src/gateway/wallets.js";
import type { HostedCommand } from "../src/hosted-commands.js";
import { buildApp } from "../src/http.js";
import { closeSpendPools } from "../src/spend.js";
import { gatewayConfig, ORIGIN, signedInAccount } from "./gateway-fixtures.js";
import { migratedSchema, TEST_DATABASE_URL } from "./pg-schema.js";
import { softAuthenticator } from "./webauthn-fixtures.js";

const HOSTED_TOKEN = "b".repeat(40);
const OWN_EVM = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const COLD_EVM = "0x1111111111111111111111111111111111111111";
const STRANGER_EVM = "0x4444444444444444444444444444444444444444";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ARB_USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const OWN_SOL = new PublicKey(new Uint8Array(32).fill(5)).toBase58();
const COLD_SOL = new PublicKey(new Uint8Array(32).fill(9)).toBase58();

function caseVariant(address: string): string {
  for (let index = 0; index < address.length; index += 1) {
    const char = address.charAt(index);
    const flipped = char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase();
    if (flipped === char) continue;
    const variant = address.slice(0, index) + flipped + address.slice(index + 1);
    try {
      if (new PublicKey(variant).toBase58() === variant) return variant;
    } catch {
      continue;
    }
  }
  throw new Error("no valid case variant");
}

const COLD_SOL_LOOKALIKE = caseVariant(COLD_SOL);
const usdc = (dollars: number) => String(Math.round(dollars * 1_000_000));

type Reply = { isError: boolean; text: string; body: Record<string, unknown> | null };

async function harness(options: {
  agentChains?: string[];
  agentActions?: ("swap" | "transfer" | "bridge")[];
  walletChains?: string[];
  walletActions?: ("swap" | "transfer" | "bridge")[];
  destinations?: { family: "evm" | "solana"; address: string; label: string }[];
  tokenAllowlist?: { chain: string; address: string }[] | null;
  maxTxUsd?: number;
  dailyUsd?: number;
  walletDailyUsd?: number;
  approvalAboveUsd?: number | null;
  priceProbe?: string;
  failFirstPlan?: boolean;
} = {}) {
  const { pool, drop } = await migratedSchema();
  const seen: WalletCommand[] = [];
  const depsFor = async (command: WalletCommand, hosted: HostedCommand): Promise<CommandDeps> => {
    seen.push(command);
    if (hosted.kind === "quote" && hosted.purpose === "price") {
      return {
        quote: async ({ sell }) => options.priceProbe ? {
          planId: "probe", kind: "aggregator", hops: [], priceImpactPct: 0, feeUsd: 0, buyAmount: options.priceProbe, chain: sell.chain, chainKey: sell.chainKey,
        } : null,
      };
    }
    if (hosted.kind === "bridge") {
      if (options.failFirstPlan && seen.length === 1) throw new Error("bridge planner unavailable");
      return {
        bridge: {
          policy: {
            enabledChainKeys: new Set(["base", "arbitrum", "solana"]),
            allowlist: [],
            senders: [],
            assets: QUOTE_ASSETS,
            prices: async () => () => 1,
            maxBridgeUsd: null,
            maxFeeBps: null,
            dailyBridgeCap: null,
          },
          quotes: async (route) => [
            { provider: "lifi", executable: true, feeUsd: 0.035, amountInUsd: route.amountInUsd, destination: route.destination },
            { provider: "across", executable: true, feeUsd: 0.015, amountInUsd: route.amountInUsd, destination: route.destination },
            { provider: "relay", executable: false, feeUsd: 0.022, amountInUsd: route.amountInUsd, destination: route.destination },
          ],
        },
        execute: async () => {
          throw new Error("a hosted bridge reached execute");
        },
      };
    }
    return {
      execute: async () => {
        throw new Error("a hosted command reached execute");
      },
    };
  };
  const executorApp = await buildApp({ authTokens: ["executor-token-123456"], logger: false });
  const database = new URL(TEST_DATABASE_URL!);
  const executorDb = `executor_${randomBytes(6).toString("hex")}`;
  await pool.query(`CREATE DATABASE ${executorDb}`);
  database.pathname = "/" + executorDb;
  registerHostedRoutes(executorApp, { token: HOSTED_TOKEN, depsFor, databaseUrl: database.href });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const reply = await executorApp.inject({
      method: "POST",
      url: new URL(String(input)).pathname,
      headers: init?.headers as Record<string, string>,
      payload: String(init?.body ?? ""),
    });
    return new Response(reply.body, { status: reply.statusCode });
  }) as typeof fetch;
  const executor: ExecutorClient = executorClient({ url: new URL("http://executor.internal:8080"), token: HOSTED_TOKEN }, fetchImpl);

  const app = await buildGateway({ config: gatewayConfig(), pool, logger: false, keys: { key: async () => null }, executor, turnkey: null, delegation: null });
  const user = await signedInAccount(pool);
  const created = await createWallet(pool, user.accountId, { label: "main", level: "enclave" });
  const walletId = "walletId" in created ? created.walletId : "";
  await pool.query("INSERT INTO wallet_addresses (wallet_id, family, address) VALUES ($1, 'evm', $2), ($1, 'solana', $3)", [walletId, OWN_EVM, OWN_SOL]);
  const policy = await pool.query("SELECT document FROM policies WHERE wallet_id = $1", [walletId]);
  await pool.query("UPDATE policies SET document = $2 WHERE wallet_id = $1", [
    walletId,
    JSON.stringify({
      ...policy.rows[0].document,
      chains: options.walletChains ?? ["base", "arbitrum", "solana"],
      actions: options.walletActions ?? ["swap", "transfer", "bridge"],
      destinations: options.destinations ?? [
        { family: "evm", address: COLD_EVM, label: "cold-evm" },
        { family: "solana", address: COLD_SOL, label: "cold-sol" },
      ],
      tokenAllowlist: options.tokenAllowlist === undefined ? null : options.tokenAllowlist,
      dailyUsd: options.walletDailyUsd ?? 100,
      maxTxUsd: 50,
      approvalAboveUsd: options.approvalAboveUsd ?? null,
    }),
  ]);
  const agent = await createAgent(pool, {
    accountId: user.accountId,
    walletId,
    name: "bot",
    limits: {
      chains: options.agentChains ?? ["base", "arbitrum", "solana"],
      actions: options.agentActions ?? ["swap", "transfer", "bridge"],
      maxTxUsd: options.maxTxUsd ?? 20,
      dailyUsd: options.dailyUsd ?? 40,
    },
  });
  if ("refused" in agent) throw new Error(agent.refused);

  const authenticator = softAuthenticator({ rpId: "whale.example", origin: ORIGIN });
  const registration = (await app.inject({ method: "POST", url: "/api/passkeys/options", headers: user.headers, payload: {} })).json();
  assert.equal((await app.inject({ method: "POST", url: "/api/passkeys", headers: user.headers, payload: { credential: authenticator.register(registration.challenge), label: "Mac" } })).statusCode, 201);

  const call = async (name: string, args: Record<string, unknown>, apiKey = agent.apiKey): Promise<Reply> => {
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } },
    });
    const result = response.json().result as { isError: boolean; content: { text: string }[] };
    const text = result.content[0]?.text ?? "";
    let body: Record<string, unknown> | null = null;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = null;
    }
    return { isError: result.isError, text, body };
  };

  const approve = async (approvalId: string) => {
    const approval = (await app.inject({ method: "GET", url: "/api/approvals", headers: user.headers })).json().approvals.find((entry: { id: string }) => entry.id === approvalId);
    const stepUp = (await app.inject({ method: "POST", url: "/api/passkeys/step-up", headers: user.headers, payload: { action: { kind: "approval.approve", approvalId, command: approval.command } } })).json();
    return app.inject({ method: "POST", url: `/api/approvals/${approvalId}/approve`, headers: user.headers, payload: { assertion: authenticator.assert(stepUp.challenge) } });
  };

  return {
    app,
    pool,
    user,
    walletId,
    agentId: agent.agentId,
    executor,
    seen,
    call,
    approve,
    drop: async () => {
      await app.close();
      await executorApp.close();
      await closeSpendPools();
      await pool.query(`DROP DATABASE ${executorDb}`);
      await drop();
    },
  };
}

test("only the active wallet's chain-matched addresses are automatic bridge destinations", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, walletId, user, agentId, executor, seen, call, drop } = await harness({ destinations: [] });
  try {
    const bridge = (toChain: string, to: string, idempotencyKey: string, dollars = 1) =>
      call("bridge", { fromChain: "base", toChain, asset: "USDC", to, amount: usdc(dollars), idempotencyKey });
    assert.match((await bridge("arbitrum", OWN_EVM, "pending-own")).text, /destination list/);
    await pool.query("UPDATE wallets SET level = 'self_hosted', status = 'active' WHERE id = $1", [walletId]);
    const spoof = await call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: OWN_EVM, amount: usdc(1), idempotencyKey: "inject-route", bridgeRoute: { sender: COLD_EVM, destination: OWN_EVM } });
    assert.equal(spoof.isError, true);
    const evm = await bridge("arbitrum", OWN_EVM.replaceAll("a", "A"), "own-evm-bridge");
    assert.equal(evm.body?.broadcast, false, evm.text);
    assert.equal((evm.body?.plan as { kind: string }).kind, "would_send", evm.text);
    const sol = await bridge("solana", OWN_SOL, "own-sol-bridge");
    assert.equal(sol.body?.broadcast, false, sol.text);
    assert.equal((sol.body?.plan as { kind: string }).kind, "would_send", sol.text);
    const status = (await call("wallet_status", {})).body;
    assert.deepEqual(status?.destinations, []);
    assert.deepEqual(status?.ownBridgeDestinations, [{ family: "evm", address: OWN_EVM }, { family: "solana", address: OWN_SOL }]);
    assert.match((await bridge("solana", OWN_SOL, "own-over-cap", 21)).text, /per-transaction cap/);
    const other = await createWallet(pool, user.accountId, { level: "self_hosted", label: "other" });
    assert.ok("walletId" in other);
    await pool.query("UPDATE wallets SET status = 'active' WHERE id = $1", [other.walletId]);
    await pool.query("INSERT INTO wallet_addresses (wallet_id, family, address) VALUES ($1, 'evm', $2)", [other.walletId, COLD_EVM]);
    assert.match((await bridge("arbitrum", COLD_EVM, "other-wallet")).text, /destination list/);
    assert.match((await bridge("arbitrum", STRANGER_EVM, "third-party")).text, /destination list/);
    assert.match((await bridge("solana", caseVariant(OWN_SOL), "sol-case")).text, /destination list/);
    assert.match((await bridge("solana", OWN_EVM, "wrong-family")).text, /destination list/);
    assert.match((await bridge("arbitrum", OWN_SOL, "wrong-family-reverse")).text, /destination list/);
    const transfer = await call("transfer", { chain: "base", token: BASE_USDC, to: OWN_EVM, amount: usdc(1), idempotencyKey: "own-transfer" });
    assert.match(transfer.text, /destination list/);
    assert.equal(seen.length, 2);
    for (const target of [walletId, other.walletId]) {
      const reply = await executor.run({
        accountId: user.accountId, walletId: target, agentId, issuedAt: new Date().toISOString(),
        command: {
          kind: "bridge", fromChainKey: "base", toChainKey: "arbitrum", asset: "USDC", amount: usdc(1),
          sender: target === walletId ? OWN_EVM : COLD_EVM, to: COLD_EVM, idempotencyKey: "spoof-" + target,
        },
      });
      assert.partialDeepStrictEqual(reply, { plan: { kind: "skip" }, quotes: [], broadcast: false });
    }
  } finally {
    await drop();
  }
});

test("a hosted bridge call returns a ranked plan for an allowed route and broadcast: false, and releases its dry-run reservation", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, seen, call, drop } = await harness();
  try {
    const reply = await call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: COLD_EVM.toUpperCase().replace("0X", "0x"), amount: usdc(10), idempotencyKey: "bridge-0001" });
    assert.equal(reply.isError, false, reply.text);
    assert.equal(reply.body?.kind, "bridge");
    assert.equal(reply.body?.broadcast, false);
    const quotes = reply.body?.quotes as { provider: string; feeUsd: number }[];
    assert.deepEqual(quotes.map((entry) => entry.provider), ["across", "relay", "lifi"]);
    const plan = reply.body?.plan as { kind: string; broadcast: boolean; quote: { provider: string; amountInUsd: number; destination: { chainKey: string; address: string } } };
    assert.equal(plan.kind, "would_send");
    assert.equal(plan.broadcast, false);
    assert.equal(plan.quote.provider, "across");
    assert.equal(plan.quote.amountInUsd, 10);
    assert.equal(plan.quote.destination.chainKey, "arbitrum");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.kind, "bridge");
    const spend = await pool.query("SELECT state FROM agent_spends WHERE idempotency_key = 'bridge-0001'");
    assert.equal(spend.rows[0]?.state, "released");
    const events = await pool.query("SELECT action FROM audit_events WHERE actor = 'agent' ORDER BY id");
    assert.deepEqual(events.rows.map((row) => row.action), ["mcp.bridge_planned"]);
  } finally {
    await drop();
  }
});

test("an abandoned bridge plan releases the reservation and allows a retry with the same key", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, call, drop } = await harness({ failFirstPlan: true });
  try {
    const request = { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: COLD_EVM, amount: usdc(1), idempotencyKey: "bridge-retry" };
    const failed = await call("bridge", request);
    assert.equal(failed.isError, true, failed.text);
    const spend = await pool.query("SELECT state FROM agent_spends WHERE idempotency_key = 'bridge-retry'");
    assert.equal(spend.rows[0]?.state, "released");
    const retry = await call("bridge", request);
    assert.equal(retry.body?.broadcast, false, retry.text);
    assert.partialDeepStrictEqual(retry.body, { plan: { kind: "would_send" } });
  } finally {
    await drop();
  }
});

test("hosted bridge refuses a destination outside the wallet's list, a disallowed chain, a disallowed action, an unlisted token, and a request over the caps", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, user, walletId, agentId, seen, call, drop } = await harness({
    agentChains: ["base", "arbitrum"],
    tokenAllowlist: [
      { chain: "base", address: BASE_USDC },
      { chain: "arbitrum", address: ARB_USDC },
    ],
    maxTxUsd: 20,
    dailyUsd: 30,
    walletDailyUsd: 35,
  });
  try {
    const badDest = await call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: STRANGER_EVM, amount: usdc(10), idempotencyKey: "bridge-bad-dest" });
    assert.equal(badDest.isError, true);
    assert.match(badDest.text, /destination list/);

    const badToChain = await call("bridge", { fromChain: "base", toChain: "solana", asset: "USDC", to: COLD_SOL, amount: usdc(10), idempotencyKey: "bridge-bad-to" });
    assert.equal(badToChain.isError, true);
    assert.match(badToChain.text, /outside this agent's chains/);

    const badFromChain = await call("bridge", { fromChain: "solana", toChain: "base", asset: "USDC", to: COLD_EVM, amount: usdc(10), idempotencyKey: "bridge-bad-from" });
    assert.equal(badFromChain.isError, true);
    assert.match(badFromChain.text, /outside this agent's chains/);

    const sameChain = await call("bridge", { fromChain: "base", toChain: "base", asset: "USDC", to: COLD_EVM, amount: usdc(10), idempotencyKey: "bridge-same-chain" });
    assert.equal(sameChain.isError, true);
    assert.match(sameChain.text, /same/);

    const overPerTx = await call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: COLD_EVM, amount: usdc(25), idempotencyKey: "bridge-over-tx" });
    assert.equal(overPerTx.isError, true);
    assert.match(overPerTx.text, /per-transaction cap/);

    const day = new Date().toISOString().slice(0, 10);
    await pool.query(
      "INSERT INTO agent_spends (agent_id, idempotency_key, binding, account_id, wallet_id, usd, day, state) VALUES ($1, 'prior-spend', 'b', $2, $3, 25, $4::date, 'committed')",
      [agentId, user.accountId, walletId, day],
    );
    const overAgentDaily = await call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: COLD_EVM, amount: usdc(10), idempotencyKey: "bridge-over-daily" });
    assert.equal(overAgentDaily.isError, true);
    assert.match(overAgentDaily.text, /above this agent's 30\.00 USD daily cap/);

    const other = await createAgent(pool, { accountId: user.accountId, walletId, name: "other", limits: { chains: ["base", "arbitrum"], actions: ["bridge"], maxTxUsd: 20, dailyUsd: 35 } });
    if ("refused" in other) throw new Error(other.refused);
    const overWalletDaily = await call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: COLD_EVM, amount: usdc(15), idempotencyKey: "bridge-wallet-daily" }, other.apiKey);
    assert.equal(overWalletDaily.isError, true);
    assert.match(overWalletDaily.text, /above the wallet's 35\.00 USD daily cap/);

    const noBridgeAction = await createAgent(pool, { accountId: user.accountId, walletId, name: "swap-only", limits: { chains: ["base", "arbitrum"], actions: ["swap"], maxTxUsd: 20, dailyUsd: 30 } });
    if ("refused" in noBridgeAction) throw new Error(noBridgeAction.refused);
    const disallowedAction = await call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: COLD_EVM, amount: usdc(5), idempotencyKey: "bridge-no-action" }, noBridgeAction.apiKey);
    assert.equal(disallowedAction.isError, true);
    assert.match(disallowedAction.text, /may not bridge/);

    const policy = await pool.query("SELECT document FROM policies WHERE wallet_id = $1", [walletId]);
    await pool.query("UPDATE policies SET document = $2 WHERE wallet_id = $1", [
      walletId,
      JSON.stringify({ ...policy.rows[0].document, tokenAllowlist: [{ chain: "base", address: BASE_USDC }] }),
    ]);
    const unlistedToken = await call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: COLD_EVM, amount: usdc(5), idempotencyKey: "bridge-unlisted-tok" });
    assert.equal(unlistedToken.isError, true);
    assert.match(unlistedToken.text, /token list/);

    assert.equal(seen.length, 0);
  } finally {
    await drop();
  }
});

test("two Solana-style addresses that differ only in case do not match on hosted bridge", { skip: !TEST_DATABASE_URL }, async () => {
  const { seen, call, drop } = await harness();
  try {
    const exact = await call("bridge", { fromChain: "base", toChain: "solana", asset: "USDC", to: COLD_SOL, amount: usdc(10), idempotencyKey: "bridge-sol-exact" });
    assert.equal(exact.isError, false, exact.text);
    assert.equal(exact.body?.broadcast, false);
    assert.equal(seen.length, 1);

    const lookalike = await call("bridge", { fromChain: "base", toChain: "solana", asset: "USDC", to: COLD_SOL_LOOKALIKE, amount: usdc(10), idempotencyKey: "bridge-sol-case" });
    assert.equal(lookalike.isError, true);
    assert.match(lookalike.text, /destination list/);
    assert.equal(seen.length, 1);
  } finally {
    await drop();
  }
});

test("hosted bridge above the approval threshold asks for a passkey approval and plans with broadcast: false once approved", { skip: !TEST_DATABASE_URL }, async () => {
  const { seen, call, approve, drop } = await harness({ approvalAboveUsd: 10 });
  try {
    const asked = await call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: COLD_EVM, amount: usdc(15), idempotencyKey: "bridge-approval" });
    assert.equal(asked.isError, false, asked.text);
    assert.equal(asked.body?.status, "approval_required");
    assert.equal(seen.length, 0);

    assert.equal((await approve(String(asked.body?.approvalId))).statusCode, 200);
    const planned = await call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: COLD_EVM, amount: usdc(15), idempotencyKey: "bridge-approval" });
    assert.equal(planned.isError, false, planned.text);
    assert.equal(planned.body?.kind, "bridge");
    assert.equal(planned.body?.broadcast, false);
    assert.equal(seen.length, 1);
  } finally {
    await drop();
  }
});

test("an approved owner bridge stays within limits and stops when the destination freezes", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, user, walletId, call, seen, approve, drop } = await harness({ approvalAboveUsd: 10 });
  try {
    const recipient = await createWallet(pool, user.accountId, { level: "self_hosted", label: "savings" });
    assert.ok("walletId" in recipient);
    await pool.query("UPDATE wallets SET status = 'active' WHERE id = $1", [recipient.walletId]);
    await pool.query("INSERT INTO wallet_addresses (wallet_id, family, address) VALUES ($1, 'evm', $2)", [recipient.walletId, COLD_EVM]);
    await pool.query("UPDATE wallets SET live = true WHERE id = $1", [walletId]);
    const bridge = (idempotencyKey: string, dollars: number) => call("bridge", { fromChain: "base", toChain: "arbitrum", asset: "USDC", to: COLD_EVM, amount: usdc(dollars), idempotencyKey });
    assert.equal((await bridge("owner-small", 1)).body?.broadcast, false);
    assert.equal((await bridge("owner-large", 21)).isError, true);
    const pending = await bridge("owner-threshold", 15);
    assert.equal(pending.body?.status, "approval_required");
    assert.equal((await approve(String(pending.body?.approvalId))).statusCode, 200);
    await pool.query("UPDATE wallets SET status = 'frozen' WHERE id = $1", [recipient.walletId]);
    assert.match((await bridge("owner-threshold", 15)).text, /frozen/);
    assert.match((await bridge("owner-frozen", 1)).text, /frozen/);
    assert.equal(seen.length, 1);
  } finally {
    await drop();
  }
});

test("hosted gas delivery binds the output asset to its allowlist and idempotency key", { skip: !TEST_DATABASE_URL }, async () => {
  const { seen, call, drop, pool, walletId } = await harness();
  try {
    const request = { fromChain: "base", toChain: "solana", asset: "USDC", toAsset: "SOL", to: COLD_SOL, amount: usdc(1), idempotencyKey: "bridge-gas" };
    const result = await call("bridge", request);
    assert.equal(result.isError, false, result.text);
    assert.equal(result.body?.broadcast, false);
    assert.equal(seen[0]?.kind, "bridge");
    assert.equal(seen[0].toAsset, request.toAsset);
    assert.equal(seen[0].destination.address, COLD_SOL);
    const replay = await call("bridge", { ...request, toAsset: request.asset });
    assert.equal(replay.isError, true);
    const policy = await pool.query("SELECT document FROM policies WHERE wallet_id = $1", [walletId]);
    const tokenAllowlist = [{ chain: "base", address: BASE_USDC }, { chain: "solana", address: QUOTE_ASSETS.solana.find((asset) => asset.symbol === "USDC")!.address }];
    await pool.query("UPDATE policies SET document = $2 WHERE wallet_id = $1", [walletId, JSON.stringify({ ...policy.rows[0].document, tokenAllowlist })]);
    const denied = await call("bridge", { ...request, idempotencyKey: "bridge-unlisted-gas" });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /token list/);
    assert.equal(seen.length, 1);
  } finally {
    await drop();
  }
});

test("hosted ETH bridges fail closed if the source price is missing or exceeds the agent cap", { skip: !TEST_DATABASE_URL }, async () => {
  for (const priceProbe of [undefined, usdc(1)]) {
    const { seen, call, drop } = await harness({ priceProbe });
    try {
      const request = { fromChain: "base", toChain: "arbitrum", asset: "ETH", to: COLD_EVM, amount: (10n ** 18n).toString(), idempotencyKey: "bridge-native-source" };
      const reply = await call("bridge", request);
      assert.equal(reply.isError, true);
      assert.match(reply.text, priceProbe ? /per-transaction cap/ : /could not price/);
      assert.deepEqual(seen.map((command) => command.kind), ["quote", "quote"]);
    } finally {
      await drop();
    }
  }
});

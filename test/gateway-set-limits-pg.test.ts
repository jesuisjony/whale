import assert from "node:assert/strict";
import test from "node:test";
import { createAgent } from "../src/gateway/agents.js";
import { buildGateway } from "../src/gateway/app.js";
import type { ExecutorClient } from "../src/gateway/executor-client.js";
import { createWallet } from "../src/gateway/wallets.js";
import type { HostedRequest } from "../src/hosted-commands.js";
import { gatewayConfig, signedInAccount } from "./gateway-fixtures.js";
import { migratedSchema, TEST_DATABASE_URL } from "./pg-schema.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const OWN = "0x9999999999999999999999999999999999999999";
const COLD = "0x2222222222222222222222222222222222222222";
const usdc = (dollars: number) => String(Math.round(dollars * 1_000_000));

type Reply = { isError: boolean; text: string; body: Record<string, unknown> | null };

async function harness() {
  const { pool, drop } = await migratedSchema();
  const sent: HostedRequest[] = [];
  const journal = new Map<string, unknown>();
  const executor: ExecutorClient = {
    report: async (lookup) => {
      const value = journal.get(lookup.idempotencyKey);
      return value === undefined ? { state: "not_started" as const } : { state: "executed" as const, value };
    },
    run: async (request) => {
      sent.push(request);
      const value = { kind: request.command.kind, status: "sent" };
      if ("idempotencyKey" in request.command) journal.set(request.command.idempotencyKey, value);
      return value;
    },
  };
  const app = await buildGateway({ config: gatewayConfig(), pool, logger: false, keys: { key: async () => null }, executor, turnkey: null, delegation: null });
  const user = await signedInAccount(pool);
  const created = await createWallet(pool, user.accountId, { label: "main", level: "enclave" });
  const walletId = "walletId" in created ? created.walletId : "";
  await pool.query("INSERT INTO wallet_addresses (wallet_id, family, address) VALUES ($1, 'evm', $2)", [walletId, OWN]);
  const policy = await pool.query("SELECT document FROM policies WHERE wallet_id = $1", [walletId]);
  const document = {
    ...policy.rows[0].document,
    actions: ["swap", "transfer"],
    destinations: [{ family: "evm", address: COLD, label: "cold" }],
    approvalAboveUsd: null,
  };
  await pool.query("UPDATE policies SET document = $2 WHERE wallet_id = $1", [walletId, JSON.stringify(document)]);
  const agent = await createAgent(pool, { accountId: user.accountId, walletId, name: "bot", limits: { chains: ["base"], actions: ["swap", "transfer"], maxTxUsd: 20, dailyUsd: 40 } });
  if ("refused" in agent) throw new Error(agent.refused);

  const call = async (name: string, args: Record<string, unknown>): Promise<Reply> => {
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${agent.apiKey}`, accept: "application/json, text/event-stream" },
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
  const swap = (key: string, dollars: number) => call("swap", { chain: "base", sellToken: USDC, buyToken: WETH, sellAmount: usdc(dollars), idempotencyKey: key });
  const transfer = (key: string, dollars: number) => call("transfer", { chain: "base", token: USDC, to: COLD, amount: usdc(dollars), idempotencyKey: key });
  const auditEvents = async () => (await pool.query("SELECT actor, action, detail FROM audit_events WHERE action = 'agent.limits_lowered' ORDER BY id")).rows;
  return { pool, walletId, agentId: agent.agentId, sent, call, swap, transfer, auditEvents, drop: async () => (await app.close(), await drop()) };
}

test("set_limits lowers an agent's caps, updates wallet_status, enforces them on the next swap and transfer, and writes one audit event per change", { skip: !TEST_DATABASE_URL }, async () => {
  const { sent, call, swap, transfer, auditEvents, drop } = await harness();
  try {
    const lowered = await call("set_limits", { maxTxUsd: 10, dailyUsd: 15 });
    assert.equal(lowered.isError, false, lowered.text);
    assert.deepEqual(lowered.body, {
      limits: { chains: ["base"], actions: ["swap", "transfer"], maxTxUsd: 10, dailyUsd: 15 },
      remainingTodayUsd: 15,
      changed: true,
    });

    const status = await call("wallet_status", {});
    assert.equal(status.isError, false, status.text);
    assert.deepEqual(status.body?.limits, { chains: ["base"], actions: ["swap", "transfer"], maxTxUsd: 10, dailyUsd: 15 });
    assert.equal(status.body?.remainingTodayUsd, 15);

    const swapOverTx = await swap("swap-over-tx", 11);
    assert.equal(swapOverTx.isError, true);
    assert.match(swapOverTx.text, /above this agent's 10\.00 USD per-transaction cap/);

    const xferOverTx = await transfer("xfer-over-tx", 11);
    assert.equal(xferOverTx.isError, true);
    assert.match(xferOverTx.text, /above this agent's 10\.00 USD per-transaction cap/);

    assert.equal((await swap("swap-ok-1", 8)).isError, false);
    assert.equal((await transfer("xfer-over-daily", 8)).isError, true);
    assert.match((await transfer("xfer-over-daily-2", 8)).text, /above this agent's 15\.00 USD daily cap/);
    assert.equal((await transfer("xfer-ok-2", 6)).isError, false);
    assert.equal(sent.length, 2);

    const same = await call("set_limits", { maxTxUsd: 10, dailyUsd: 15 });
    assert.equal(same.isError, false, same.text);
    assert.equal(same.body?.changed, false);
    assert.equal(same.body?.remainingTodayUsd, 1);

    const events = await auditEvents();
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
      actor: "agent",
      action: "agent.limits_lowered",
      detail: { before: { maxTxUsd: 20, dailyUsd: 40 }, after: { maxTxUsd: 10, dailyUsd: 15 } },
    });
  } finally {
    await drop();
  }
});

test("set_limits refuses raises, clears, wallet-cap breaches, and dailyUsd < maxTxUsd without changing limits or writing audit events", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, walletId, agentId, call, auditEvents, drop } = await harness();
  try {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ maxTxUsd: 25 }, /cannot be raised.*dashboard.*passkey.*immediately/i],
      [{ dailyUsd: 50 }, /cannot be raised.*dashboard.*passkey.*immediately/i],
      [{ maxTxUsd: 60 }, /above the wallet's cap.*dashboard.*passkey.*immediately/i],
      [{ dailyUsd: 120 }, /above the wallet's cap.*dashboard.*passkey.*immediately/i],
      [{ maxTxUsd: null }, /clearing a limit is not allowed.*dashboard.*passkey.*immediately/i],
      [{ dailyUsd: null }, /clearing a limit is not allowed.*dashboard.*passkey.*immediately/i],
      [{ dailyUsd: 15 }, /dailyUsd must be at least maxTxUsd/],
      [{ maxTxUsd: 15, dailyUsd: 10 }, /dailyUsd must be at least maxTxUsd/],
      [{}, /provide at least one of maxTxUsd or dailyUsd/],
    ];
    for (const [args, pattern] of cases) {
      const reply = await call("set_limits", args);
      assert.equal(reply.isError, true, JSON.stringify(args));
      assert.match(reply.text, pattern, JSON.stringify(args));
    }

    const storedBefore = (await pool.query("SELECT limits FROM agents WHERE id = $1", [agentId])).rows[0].limits;
    assert.deepEqual(storedBefore, { chains: ["base"], actions: ["swap", "transfer"], maxTxUsd: 20, dailyUsd: 40 });
    assert.deepEqual(await auditEvents(), []);

    const policy = await pool.query("SELECT document FROM policies WHERE wallet_id = $1", [walletId]);
    await pool.query("UPDATE policies SET document = $2 WHERE wallet_id = $1", [walletId, JSON.stringify({ ...policy.rows[0].document, maxTxUsd: 12, dailyUsd: 25 })]);

    const aboveNarrowed = await call("set_limits", { maxTxUsd: 15 });
    assert.equal(aboveNarrowed.isError, true);
    assert.match(aboveNarrowed.text, /above the wallet's cap.*dashboard.*passkey.*immediately/i);

    const status = await call("wallet_status", {});
    assert.deepEqual(status.body?.limits, { chains: ["base"], actions: ["swap", "transfer"], maxTxUsd: 12, dailyUsd: 25 });
    const storedAfter = (await pool.query("SELECT limits FROM agents WHERE id = $1", [agentId])).rows[0].limits;
    assert.deepEqual(storedAfter, { chains: ["base"], actions: ["swap", "transfer"], maxTxUsd: 20, dailyUsd: 40 });
    assert.deepEqual(await auditEvents(), []);
  } finally {
    await drop();
  }
});

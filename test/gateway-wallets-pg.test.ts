import assert from "node:assert/strict";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import test, { mock } from "node:test";
import { authenticateApiKey } from "../src/gateway/agents.js";
import { buildGateway, type GatewayDeps } from "../src/gateway/app.js";
import { createWallet } from "../src/gateway/wallets.js";
import { gatewayConfig, ORIGIN, signedInAccount } from "./gateway-fixtures.js";
import { migratedSchema, TEST_DATABASE_URL } from "./pg-schema.js";

const LIMITS = { chains: ["base"], actions: ["swap"], maxTxUsd: 20, dailyUsd: 40 };

async function harness(executor: GatewayDeps["executor"] = null) {
  const { pool, drop } = await migratedSchema();
  const app = await buildGateway({ config: gatewayConfig(), pool, executor, logger: false, keys: { key: async () => null } });
  return { app, pool, drop: async () => (await app.close(), await drop()) };
}

test("a signed-in user creates a wallet with the default policy and an agent with a one-time API key", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, drop } = await harness();
  try {
    const { headers } = await signedInAccount(pool);
    const created = await app.inject({ method: "POST", url: "/api/wallets", headers, payload: { label: "main", level: "enclave" } });
    assert.equal(created.statusCode, 201);
    const wallet = created.json();
    assert.equal(wallet.status, "pending");
    assert.equal(wallet.live, false);
    assert.equal(wallet.policy.maxTxUsd, 50);

    const unavailable = await app.inject({ method: "POST", url: "/api/wallets", headers, payload: { label: "x", level: "smart_account" } });
    assert.deepEqual([unavailable.statusCode, unavailable.json().error], [409, "level_unavailable"]);

    const tooWide = await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/agents`, headers, payload: { name: "bot", limits: { ...LIMITS, maxTxUsd: 500, dailyUsd: 500 } } });
    assert.deepEqual([tooWide.statusCode, tooWide.json().error], [400, "limits_outside_policy"]);

    const agent = await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/agents`, headers, payload: { name: "bot", limits: LIMITS } });
    assert.equal(agent.statusCode, 201);
    const { agentId, apiKey } = agent.json();
    const context = await authenticateApiKey(pool, apiKey);
    assert.ok(context && !("frozen" in context));
    assert.equal(context.agentId, agentId);
    assert.deepEqual(context.limits, LIMITS);
    assert.equal(await authenticateApiKey(pool, apiKey.slice(0, -1) + (apiKey.endsWith("A") ? "B" : "A")), null);

    const stored = await pool.query("SELECT secret_hash FROM agent_credentials");
    assert.equal(JSON.stringify(stored.rows).includes(apiKey.split("_").slice(2).join("_")), false);

    const listed = await app.inject({ method: "GET", url: `/api/wallets/${wallet.id}/agents`, headers });
    assert.equal(listed.json().agents[0].keyPrefixes[0], `${apiKey.split("_").slice(0, 2).join("_")}_`);
    assert.equal(JSON.stringify(listed.json()).includes(apiKey), false);

    const rotated = await app.inject({ method: "POST", url: `/api/agents/${agentId}/rotate`, headers, payload: {} });
    const newKey = rotated.json().apiKey;
    assert.equal(await authenticateApiKey(pool, apiKey), null);
    assert.equal((await authenticateApiKey(pool, newKey))?.agentId, agentId);

    const revoked = await app.inject({ method: "POST", url: `/api/agents/${agentId}/revoke`, headers, payload: {} });
    assert.equal(revoked.statusCode, 204);
    assert.equal(await authenticateApiKey(pool, newKey), null);

    const actions = await pool.query("SELECT action FROM audit_events ORDER BY id");
    assert.deepEqual(actions.rows.map((row) => row.action), ["wallet.created", "agent.created", "agent.key_rotated", "agent.revoked"]);
  } finally {
    await drop();
  }
});

test("one account cannot see or touch another account's wallets and agents", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, drop } = await harness();
  try {
    const alice = await signedInAccount(pool);
    const bob = await signedInAccount(pool);
    const wallet = (await app.inject({ method: "POST", url: "/api/wallets", headers: alice.headers, payload: { label: "main", level: "enclave" } })).json();
    const { agentId, apiKey } = (await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/agents`, headers: alice.headers, payload: { name: "bot", limits: LIMITS } })).json();

    assert.deepEqual((await app.inject({ method: "GET", url: "/api/wallets", headers: bob.headers })).json(), { wallets: [] });
    assert.equal((await app.inject({ method: "GET", url: `/api/wallets/${wallet.id}/agents`, headers: bob.headers })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/agents`, headers: bob.headers, payload: { name: "x", limits: LIMITS } })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: `/api/agents/${agentId}/revoke`, headers: bob.headers, payload: {} })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: `/api/agents/${agentId}/rotate`, headers: bob.headers, payload: {} })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: "/api/wallets/not-a-uuid/agents", headers: bob.headers })).statusCode, 404);
    assert.ok(await authenticateApiKey(pool, apiKey));

    await pool.query("UPDATE wallets SET status = 'frozen'");
    assert.deepEqual(await authenticateApiKey(pool, apiKey), { frozen: true, agentId, accountId: alice.accountId, walletId: wallet.id });
    await pool.query("UPDATE wallets SET status = 'pending'");
    await pool.query("UPDATE accounts SET status = 'frozen' WHERE id = $1", [alice.accountId]);
    assert.equal(await authenticateApiKey(pool, apiKey), null);
    assert.equal((await app.inject({ method: "GET", url: "/api/wallets" })).statusCode, 401);
  } finally {
    await drop();
  }
});

test("an account holds at most ten wallets", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, drop } = await harness();
  try {
    const { accountId, headers } = await signedInAccount(pool);
    for (let index = 0; index < 10; index += 1) assert.ok("walletId" in (await createWallet(pool, accountId, { label: `w${index}`, level: "enclave" })));
    const eleventh = await app.inject({ method: "POST", url: "/api/wallets", headers, payload: { label: "w10", level: "enclave" } });
    assert.deepEqual([eleventh.statusCode, eleventh.json().error], [409, "wallet_limit"]);
  } finally {
    await drop();
  }
});

test("a chain a later build drops is dropped from stored policies and limits, never widened, and a broken document refuses the key", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, drop } = await harness();
  try {
    const { headers } = await signedInAccount(pool);
    const wallet = (await app.inject({ method: "POST", url: "/api/wallets", headers, payload: { label: "main", level: "enclave" } })).json();
    const { apiKey } = (await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/agents`, headers, payload: { name: "bot", limits: LIMITS } })).json();
    const kept = { chain: "base", address: "0x1111111111111111111111111111111111111111" };
    const gone = { chain: "dogechain", address: "0x2222222222222222222222222222222222222222" };
    await pool.query("UPDATE policies SET document = document || jsonb_build_object('chains', $1::jsonb, 'tokenAllowlist', $2::jsonb)", [
      JSON.stringify(["base", "dogechain"]),
      JSON.stringify([kept, gone]),
    ]);
    await pool.query("UPDATE agents SET limits = limits || jsonb_build_object('chains', $1::jsonb)", [JSON.stringify(["base", "dogechain"])]);

    const listed = await app.inject({ method: "GET", url: "/api/wallets", headers });
    assert.equal(listed.statusCode, 200);
    assert.deepEqual(listed.json().wallets[0].policy.chains, ["base"]);
    assert.deepEqual(listed.json().wallets[0].policy.tokenAllowlist, [kept]);
    const context = await authenticateApiKey(pool, apiKey);
    assert.ok(context && !("frozen" in context));
    assert.deepEqual(context.limits.chains, ["base"]);
    assert.deepEqual(context.policy.chains, ["base"]);

    await pool.query("UPDATE policies SET document = document || jsonb_build_object('chains', $1::jsonb, 'tokenAllowlist', $2::jsonb)", [JSON.stringify(["dogechain"]), JSON.stringify([gone])]);
    const emptied = (await app.inject({ method: "GET", url: "/api/wallets", headers })).json().wallets[0].policy;
    assert.deepEqual([emptied.chains, emptied.tokenAllowlist], [[], []]);

    await pool.query("UPDATE agents SET limits = '{\"chains\": \"base\"}'");
    assert.equal(await authenticateApiKey(pool, apiKey), null);
  } finally {
    await drop();
  }
});

test("an agent cannot be created on a frozen wallet", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, drop } = await harness();
  try {
    const { headers } = await signedInAccount(pool);
    const wallet = (await app.inject({ method: "POST", url: "/api/wallets", headers, payload: { label: "main", level: "enclave" } })).json();
    await pool.query("UPDATE wallets SET status = 'frozen'");
    const refused = await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/agents`, headers, payload: { name: "bot", limits: LIMITS } });
    assert.deepEqual([refused.statusCode, refused.json().error], [409, "wallet_frozen"]);
    assert.equal((await pool.query("SELECT id FROM agents")).rowCount, 0);
  } finally {
    await drop();
  }
});

test("a key id that collides with an existing one is drawn again", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, drop } = await harness();
  try {
    const { headers } = await signedInAccount(pool);
    const wallet = (await app.inject({ method: "POST", url: "/api/wallets", headers, payload: { label: "main", level: "enclave" } })).json();
    const { agentId } = (await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/agents`, headers, payload: { name: "bot", limits: LIMITS } })).json();
    const taken = (await pool.query<{ id: string }>("SELECT id FROM agent_credentials")).rows[0]?.id as string;
    const original = crypto.randomBytes;
    let collided = false;
    mock.method(crypto, "randomBytes", (size: number) => {
      if (size !== 6 || collided) return original(size);
      collided = true;
      return Buffer.from(taken, "hex");
    });
    syncBuiltinESMExports();
    const rotated = await app.inject({ method: "POST", url: `/api/agents/${agentId}/rotate`, headers, payload: {} });
    mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(collided, true);
    assert.equal(rotated.statusCode, 200);
    assert.equal((await authenticateApiKey(pool, rotated.json().apiKey))?.agentId, agentId);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    await drop();
  }
});

test("setup saves only the selected actions and starts with no approved recipients", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, drop } = await harness();
  try {
    const { headers } = await signedInAccount(pool);
    const create = (actions?: string[]) =>
      app.inject({ method: "POST", url: "/api/wallets", headers, payload: { label: "setup", level: "enclave", actions } });
    for (const actions of [[], ["transfer", "transfer"], ["export"]]) assert.equal((await create(actions)).statusCode, 400);
    for (const actions of [["swap", "transfer", "bridge"], ["bridge"], undefined]) {
      const response = await create(actions);
      assert.equal(response.statusCode, 201);
      const { policy, live } = response.json();
      assert.deepEqual(policy.actions, actions ?? ["swap"]);
      assert.deepEqual(policy.destinations, []);
      assert.equal(live, false);
    }
  } finally {
    await drop();
  }
});

test("only the owner can read balances and only stored addresses reach the executor", { skip: !TEST_DATABASE_URL }, async () => {
  const calls: unknown[] = [];
  let result: unknown = { kind: "balance", holdings: [] };
  const { app, pool, drop } = await harness({
    run: async (request) => {
      calls.push(request.command);
      if (!result) throw new Error("offline");
      return result;
    },
    report: async () => assert.fail(),
  });
  try {
    const { accountId, headers } = await signedInAccount(pool);
    const other = await signedInAccount(pool);
    const wallet = await createWallet(pool, accountId, { label: "test", level: "enclave" });
    assert.ok("walletId" in wallet);
    const url = `/api/wallets/${wallet.walletId}/balance?address=ignored&kind=transfer`;
    const read = () => app.inject({ method: "GET", url, headers });
    assert.deepEqual((await read()).json(), { networks: [] });
    const address = crypto.randomUUID();
    await pool.query("INSERT INTO wallet_addresses (wallet_id, family, address) VALUES ($1, 'solana', $2)", [wallet.walletId, address]);
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url, headers: other.headers })).statusCode, 404);
    assert.deepEqual(calls, []);
    assert.deepEqual((await read()).json(), { networks: [{ chain: "solana", holdings: [] }] });
    assert.deepEqual(calls, [{ kind: "balance", chainKey: "solana", address }]);
    for (result of [{ kind: "balance", holdings: [], reason: "missing RPC" }, {}, null]) {
      assert.deepEqual((await read()).json(), { networks: [{ chain: "solana", holdings: null }] });
    }
  } finally {
    await drop();
  }
});

test("only same-origin owner sessions can set account and wallet avatars", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, drop } = await harness();
  try {
    const { headers } = await signedInAccount(pool);
    const other = await signedInAccount(pool);
    const wallet = (await app.inject({ method: "POST", url: "/api/wallets", headers, payload: { label: "main", level: "enclave" } })).json();
    const list = async () => (await app.inject({ method: "GET", url: "/api/wallets", headers })).json().wallets;
    const me = async (session = headers) => (await app.inject({ method: "GET", url: "/api/me", headers: session })).json();
    assert.ok(Number.isInteger(wallet.avatarId) && wallet.avatarId >= 1 && wallet.avatarId <= 12);
    assert.equal((await list())[0].avatarId, wallet.avatarId);

    await pool.query("UPDATE accounts SET avatar_id = NULL");
    await pool.query("UPDATE wallets SET avatar_id = NULL");
    assert.equal((await me()).avatarId, undefined);
    assert.equal((await list())[0].avatarId, undefined);

    const { apiKey } = (await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/agents`, headers, payload: { name: "bot", limits: LIMITS } })).json();
    assert.ok(apiKey);
    const walletUrl = `/api/wallets/${wallet.id}/avatar`;
    for (const url of ["/api/me/avatar", walletUrl]) {
      const save = (avatarId: unknown, session = headers) => app.inject({ method: "POST", url, headers: session, payload: { avatarId } });
      for (const invalid of [0, 13, 1.5, "1", null, true]) {
        assert.equal((await save(invalid)).statusCode, 400);
      }
      assert.equal((await save(2, { ...headers, origin: "https://evil.example" })).statusCode, 403);
      assert.equal((await save(2, { origin: ORIGIN, authorization: `Bearer ${apiKey}` })).statusCode, 401);
    }
    assert.equal((await app.inject({ method: "POST", url: walletUrl, headers: other.headers, payload: { avatarId: 2 } })).statusCode, 404);
    assert.equal((await me()).avatarId, undefined);
    assert.equal((await list())[0].avatarId, undefined);

    assert.equal((await app.inject({ method: "POST", url: "/api/me/avatar", headers, payload: { avatarId: 1 } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: walletUrl, headers, payload: { avatarId: 12 } })).statusCode, 200);
    assert.equal((await me()).avatarId, 1);
    assert.equal((await me(other.headers)).avatarId, undefined);
    assert.equal((await list())[0].avatarId, 12);
  } finally {
    await drop();
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { CONTROL_SCHEMA } from "../src/spend.js";
import { authenticateApiKey, createAgent } from "../src/gateway/agents.js";
import { buildGateway } from "../src/gateway/app.js";
import { applyDueChanges, unfreezeAction, widenAction } from "../src/gateway/policy-changes.js";
import { DEFAULT_POLICY, type WalletPolicy, type AgentLimits } from "../src/gateway/policy.js";
import { gatewayConfig, signedInAccount } from "./gateway-fixtures.js";
import { migratedSchema, TEST_DATABASE_URL } from "./pg-schema.js";
import { softAuthenticator } from "./webauthn-fixtures.js";

const RP = { rpId: "whale.example", origin: "https://whale.example" };

async function harness(setup: { processClock?: boolean; killSwitch?: boolean } = {}) {
  const { pool, drop } = await migratedSchema();
  let clock = Date.UTC(2026, 10, 3, 12);
  const now = setup.processClock ? undefined : () => clock;
  const app = await buildGateway({ config: { ...gatewayConfig(), killSwitch: setup.killSwitch ?? false }, pool, logger: false, keys: { key: async () => null }, executor: null, now, turnkey: null, delegation: null });
  assert.equal((await app.inject({ method: "GET", url: "/api/meta" })).json().passkeyWalletsConfigured, false);
  const user = await signedInAccount(pool);
  const authenticator = softAuthenticator(RP);
  const options = (await app.inject({ method: "POST", url: "/api/passkeys/options", headers: user.headers, payload: {} })).json();
  await app.inject({ method: "POST", url: "/api/passkeys", headers: user.headers, payload: { credential: authenticator.register(options.challenge), label: "Mac" } });
  const wallet = (await app.inject({ method: "POST", url: "/api/wallets", headers: user.headers, payload: { label: "main", level: "enclave" } })).json();
  const approve = async (action: unknown) => {
    const stepUp = (await app.inject({ method: "POST", url: "/api/passkeys/step-up", headers: user.headers, payload: { action } })).json();
    return authenticator.assert(stepUp.challenge);
  };
  const put = (payload: unknown) => app.inject({ method: "PUT", url: `/api/wallets/${wallet.id}/policy`, headers: user.headers, payload: payload as Record<string, unknown> });
  return { app, pool, user, wallet, approve, put, advance: (ms: number) => (clock += ms), now: () => clock, drop: async () => (await app.close(), await drop()) };
}

async function holdLock(pool: pg.Pool, sql: string, params: unknown[]) {
  const holder = await pool.connect();
  await holder.query("BEGIN");
  await holder.query(sql, params);
  const pid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid as number;
  const watcher = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await watcher.connect();
  const queued = async (count: number) => {
    const found = await watcher.query<{ n: number }>(
      `WITH RECURSIVE queue(pid) AS (SELECT $1::int UNION SELECT a.pid FROM pg_stat_activity a JOIN queue q ON q.pid = ANY(pg_blocking_pids(a.pid)))
       SELECT count(*)::int - 1 AS n FROM queue`,
      [pid],
    );
    return (found.rows[0]?.n ?? 0) >= count;
  };
  const waitingBehind = async (count: number) => {
    for (let tries = 0; tries < 1500; tries += 1) {
      if (await queued(count)) return;
      await delay(10);
    }
    await release();
    throw new Error(`fewer than ${count} transactions queued behind the held lock`);
  };
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await holder.query("COMMIT");
    holder.release();
    await watcher.end();
  };
  return { waitingBehind, release };
}

const LEGACY_DELAY_MS = 24 * 60 * 60 * 1000;

async function legacyChange(pool: pg.Pool, walletId: string, baseVersion: number, document: WalletPolicy, now: number) {
  const inserted = await pool.query<{ id: string }>(
    "INSERT INTO policy_changes (wallet_id, base_version, document, direction, effective_at, requested_at) VALUES ($1, $2, $3, 'widen', $4, $5) RETURNING id",
    [walletId, baseVersion, JSON.stringify(document), new Date(now + LEGACY_DELAY_MS), new Date(now)],
  );
  return inserted.rows[0]!.id;
}

test("narrowing applies at once and widening applies immediately after passkey approval for that exact document", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, wallet, approve, put, advance, now, drop } = await harness();
  try {
    const narrowed = await put({ baseVersion: 1, document: { ...DEFAULT_POLICY, maxTxUsd: 10 } });
    assert.deepEqual(narrowed.json(), { status: "applied", version: 2 });
    assert.equal((await put({ baseVersion: 1, document: DEFAULT_POLICY })).statusCode, 409);

    const wider = { ...DEFAULT_POLICY, chains: ["base", "arbitrum", "solana"], maxTxUsd: 80, dailyUsd: 200 };
    const pendingId = await legacyChange(pool, wallet.id, 2, DEFAULT_POLICY, now());
    const pending = async () => (await app.inject({ method: "GET", url: `/api/wallets/${wallet.id}/policy/pending`, headers: user.headers })).json().pending;
    const policy = async () => (await pool.query("SELECT version, document FROM policies WHERE wallet_id = $1", [wallet.id])).rows[0];
    assert.equal((await put({ baseVersion: 2, document: wider })).statusCode, 428);
    assert.deepEqual(await policy(), { version: 2, document: { ...DEFAULT_POLICY, maxTxUsd: 10 } });
    const legacy = await pending();
    assert.equal(legacy.id, pendingId);
    assert.deepEqual(legacy.document, DEFAULT_POLICY);
    assert.equal(legacy.effectiveAt, new Date(now() + LEGACY_DELAY_MS).toISOString());
    const wrong = await put({ baseVersion: 2, document: wider, assertion: await approve(widenAction(wallet.id, 2, { ...wider, maxTxUsd: 90 })) });
    assert.equal(wrong.statusCode, 403);
    assert.deepEqual(await policy(), { version: 2, document: { ...DEFAULT_POLICY, maxTxUsd: 10 } });
    assert.deepEqual(await pending(), legacy);
    const applied = await put({ baseVersion: 2, document: wider, assertion: await approve(widenAction(wallet.id, 2, wider)) });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.deepEqual(applied.json(), { status: "applied", version: 3 });
    assert.equal(await pending(), null);
    assert.equal((await pool.query("SELECT status FROM policy_changes WHERE id = $1", [pendingId])).rows[0].status, "superseded");
    const listed = (await app.inject({ method: "GET", url: "/api/wallets", headers: user.headers })).json().wallets[0];
    assert.deepEqual([listed.policyVersion, listed.policy], [3, wider]);

    const again = { ...wider, chains: [...wider.chains, "optimism"] };
    await legacyChange(pool, wallet.id, 3, again, now());
    assert.equal((await put({ baseVersion: 3, document: { ...wider, maxTxUsd: 5 } })).json().status, "applied");
    advance(LEGACY_DELAY_MS + 1);
    assert.equal(await applyDueChanges(pool, now()), 0);
    assert.equal((await app.inject({ method: "DELETE", url: `/api/wallets/${wallet.id}/policy/pending`, headers: user.headers })).statusCode, 404);

    const third = { ...wider, maxTxUsd: 6 };
    await legacyChange(pool, wallet.id, 4, third, now());
    assert.equal((await app.inject({ method: "DELETE", url: `/api/wallets/${wallet.id}/policy/pending`, headers: user.headers })).statusCode, 204);
    const actions = (await pool.query("SELECT action FROM audit_events WHERE action LIKE 'policy.%' ORDER BY id")).rows.map((row) => row.action);
    assert.deepEqual(actions, ["policy.narrowed", "policy.widened", "policy.narrowed", "policy.widen_cancelled"]);
  } finally {
    await drop();
  }
});

test("freezing stops every agent at once, and unfreezing takes a passkey", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, wallet, approve, drop } = await harness();
  try {
    const agent = await createAgent(pool, { accountId: user.accountId, walletId: wallet.id, name: "bot", limits: { chains: ["base"], actions: ["swap"], maxTxUsd: 10, dailyUsd: 20 } });
    if ("refused" in agent) throw new Error(agent.refused);
    const { apiKey } = agent;
    const frozen = { frozen: true, agentId: agent.agentId, accountId: user.accountId, walletId: wallet.id };
    const usable = async () => {
      const context = await authenticateApiKey(pool, apiKey);
      return context !== null && !("frozen" in context);
    };
    assert.equal(await usable(), true);
    assert.deepEqual((await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/freeze`, headers: user.headers, payload: {} })).json(), { status: "frozen" });
    assert.deepEqual(await authenticateApiKey(pool, apiKey), frozen);
    const forged = await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/unfreeze`, headers: user.headers, payload: { assertion: await approve(unfreezeAction("00000000-0000-4000-8000-000000000000")) } });
    assert.equal(forged.statusCode, 403);
    const thawed = await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/unfreeze`, headers: user.headers, payload: { assertion: await approve(unfreezeAction(wallet.id)) } });
    assert.deepEqual(thawed.json(), { status: "unfrozen" });
    assert.equal(await usable(), true);
    assert.deepEqual((await app.inject({ method: "POST", url: "/api/account/freeze", headers: user.headers, payload: {} })).json(), { frozen: 1 });
    assert.deepEqual(await authenticateApiKey(pool, apiKey), frozen);
    const other = await signedInAccount(pool);
    assert.equal((await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/freeze`, headers: other.headers, payload: {} })).statusCode, 404);
  } finally {
    await drop();
  }
});

test("a narrowing that races the sweep waits for it instead of deadlocking", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, wallet, put, advance, now, drop } = await harness();
  try {
    const wider = { ...DEFAULT_POLICY, maxTxUsd: 80 };
    await legacyChange(pool, wallet.id, 1, wider, now());
    advance(LEGACY_DELAY_MS + 1);
    const lock = await holdLock(pool, "SELECT 1 FROM policy_changes WHERE status = 'pending' FOR UPDATE", []);
    const sweep = applyDueChanges(pool, now());
    await lock.waitingBehind(1);
    const narrowing = put({ baseVersion: 1, document: { ...DEFAULT_POLICY, maxTxUsd: 10 } });
    await lock.waitingBehind(2);
    await lock.release();
    assert.equal(await sweep, 1);
    const narrowed = await narrowing;
    assert.equal(narrowed.statusCode, 409, narrowed.body);
    assert.equal(narrowed.json().error, "stale");
    assert.deepEqual((await put({ baseVersion: 2, document: { ...wider, maxTxUsd: 10 } })).json(), { status: "applied", version: 3 });
    const listed = (await app.inject({ method: "GET", url: "/api/wallets", headers: user.headers })).json().wallets[0];
    assert.deepEqual([listed.policyVersion, listed.policy.maxTxUsd], [3, 10]);
  } finally {
    await drop();
  }
});

test("two widenings that race answer one 200 and one 409", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, wallet, approve, put, now, drop } = await harness();
  try {
    const first = { ...DEFAULT_POLICY, maxTxUsd: 60 };
    await legacyChange(pool, wallet.id, 1, first, now());
    const [a, b] = [{ ...DEFAULT_POLICY, maxTxUsd: 70 }, { ...DEFAULT_POLICY, maxTxUsd: 80 }];
    const [approveA, approveB] = [await approve(widenAction(wallet.id, 1, a)), await approve(widenAction(wallet.id, 1, b))];
    const lock = await holdLock(pool, "SELECT 1 FROM policy_changes WHERE status = 'pending' FOR UPDATE", []);
    const earlier = put({ baseVersion: 1, document: a, assertion: approveA });
    await lock.waitingBehind(1);
    const later = put({ baseVersion: 1, document: b, assertion: approveB });
    await lock.waitingBehind(2);
    await lock.release();
    const [winner, loser] = [await earlier, await later];
    assert.equal(winner.statusCode, 200, winner.body);
    assert.equal(loser.statusCode, 409, loser.body);
    assert.equal(loser.json().error, "stale");
    const saved = await pool.query("SELECT version, document FROM policies WHERE wallet_id = $1", [wallet.id]);
    assert.deepEqual(saved.rows, [{ version: 2, document: a }]);
    assert.deepEqual((await pool.query("SELECT status FROM policy_changes")).rows, [{ status: "superseded" }]);
  } finally {
    await drop();
  }
});

test("freezing cancels a pending widening, so it never applies after unfreezing", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, wallet, approve, advance, now, drop } = await harness();
  try {
    const wider = { ...DEFAULT_POLICY, maxTxUsd: 80 };
    const changeId = await legacyChange(pool, wallet.id, 1, wider, now());
    assert.equal((await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/freeze`, headers: user.headers, payload: {} })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/api/wallets/${wallet.id}/policy/pending`, headers: user.headers })).json().pending, null);
    const thawed = await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/unfreeze`, headers: user.headers, payload: { assertion: await approve(unfreezeAction(wallet.id)) } });
    assert.equal(thawed.statusCode, 200);
    advance(LEGACY_DELAY_MS + 1);
    assert.equal(await applyDueChanges(pool, now()), 0);
    const listed = (await app.inject({ method: "GET", url: "/api/wallets", headers: user.headers })).json().wallets[0];
    assert.deepEqual([listed.policyVersion, listed.policy.maxTxUsd], [1, DEFAULT_POLICY.maxTxUsd]);
    const cancelled = await pool.query("SELECT detail FROM audit_events WHERE action = 'policy.widen_cancelled'");
    assert.deepEqual(cancelled.rows.map((row) => row.detail), [{ changeId, reason: "frozen" }]);
  } finally {
    await drop();
  }
});

test("a frozen wallet refuses a widening, even one approved with a passkey", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, wallet, approve, put, advance, now, drop } = await harness();
  try {
    assert.equal((await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/freeze`, headers: user.headers, payload: {} })).statusCode, 200);
    const wider = { ...DEFAULT_POLICY, maxTxUsd: 80 };
    const unprompted = await put({ baseVersion: 1, document: wider });
    assert.deepEqual([unprompted.statusCode, unprompted.json().error], [409, "wallet_frozen"], unprompted.body);
    const refused = await put({ baseVersion: 1, document: wider, assertion: await approve(widenAction(wallet.id, 1, wider)) });
    assert.deepEqual([refused.statusCode, refused.json().error], [409, "wallet_frozen"], refused.body);
    assert.equal((await app.inject({ method: "GET", url: `/api/wallets/${wallet.id}/policy/pending`, headers: user.headers })).json().pending, null);
    advance(LEGACY_DELAY_MS + 1);
    assert.equal(await applyDueChanges(pool, now()), 0);
    const listed = (await app.inject({ method: "GET", url: "/api/wallets", headers: user.headers })).json().wallets[0];
    assert.deepEqual([listed.status, listed.policyVersion, listed.policy.maxTxUsd], ["frozen", 1, DEFAULT_POLICY.maxTxUsd]);
  } finally {
    await drop();
  }
});

for (const scope of ["wallet", "account"] as const) {
  test(`${scope === "wallet" ? "a wallet" : "an account"} freeze that wins a race with an approved widening blocks it and cancels a legacy change`, { skip: !TEST_DATABASE_URL }, async () => {
    const { app, pool, user, wallet, approve, put, advance, now, drop } = await harness();
    try {
      const wider = { ...DEFAULT_POLICY, maxTxUsd: 80 };
      const assertion = await approve(widenAction(wallet.id, 1, wider));
      const changeId = await legacyChange(pool, wallet.id, 1, wider, now());
      const lock = await holdLock(pool, "SELECT 1 FROM wallets WHERE id = $1 FOR UPDATE", [wallet.id]);
      const url = scope === "wallet" ? `/api/wallets/${wallet.id}/freeze` : "/api/account/freeze";
      const freezing = app.inject({ method: "POST", url, headers: user.headers, payload: {} });
      await lock.waitingBehind(1);
      const widening = put({ baseVersion: 1, document: wider, assertion });
      await lock.waitingBehind(2);
      await lock.release();
      const [widened, frozen] = [await widening, await freezing];
      assert.equal(frozen.statusCode, 200, frozen.body);
      assert.deepEqual([widened.statusCode, widened.json().error], [409, "wallet_frozen"], widened.body);
      assert.equal((await app.inject({ method: "GET", url: `/api/wallets/${wallet.id}/policy/pending`, headers: user.headers })).json().pending, null);
      advance(LEGACY_DELAY_MS + 1);
      assert.equal(await applyDueChanges(pool, now()), 0);
      const listed = (await app.inject({ method: "GET", url: "/api/wallets", headers: user.headers })).json().wallets[0];
      assert.deepEqual([listed.status, listed.policyVersion, listed.policy.maxTxUsd], ["frozen", 1, DEFAULT_POLICY.maxTxUsd]);
      const cancelled = await pool.query("SELECT detail FROM audit_events WHERE action = 'policy.widen_cancelled'");
      assert.deepEqual(cancelled.rows.map((row) => row.detail), [{ changeId, reason: "frozen" }]);
    } finally {
      await drop();
    }
  });
}

test("the sweep cancels a due widening on a frozen wallet instead of applying it", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, wallet, advance, now, drop } = await harness();
  try {
    assert.equal((await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/freeze`, headers: user.headers, payload: {} })).statusCode, 200);
    const changeId = await legacyChange(pool, wallet.id, 1, { ...DEFAULT_POLICY, maxTxUsd: 80 }, now());
    advance(LEGACY_DELAY_MS + 1);
    assert.equal(await applyDueChanges(pool, now()), 0);
    const listed = (await app.inject({ method: "GET", url: "/api/wallets", headers: user.headers })).json().wallets[0];
    assert.deepEqual([listed.status, listed.policyVersion, listed.policy.maxTxUsd], ["frozen", 1, DEFAULT_POLICY.maxTxUsd]);
    const change = await pool.query("SELECT status FROM policy_changes WHERE id = $1", [changeId]);
    assert.equal(change.rows[0]?.status, "cancelled");
    const cancelled = await pool.query("SELECT actor, detail FROM audit_events WHERE action = 'policy.widen_cancelled'");
    assert.deepEqual(cancelled.rows, [{ actor: "system", detail: { changeId, reason: "frozen" } }]);
  } finally {
    await drop();
  }
});

test("the database clock timestamps an approved save and prevents early application of legacy changes", { skip: !TEST_DATABASE_URL }, async (t) => {
  const { pool, wallet, approve, put, drop } = await harness({ processClock: true });
  const day = 24 * 60 * 60 * 1000;
  try {
    const wider = { ...DEFAULT_POLICY, maxTxUsd: 80 };
    const assertion = await approve(widenAction(wallet.id, 1, wider));
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() - day });
    const appliedNow = await put({ baseVersion: 1, document: wider, assertion });
    t.mock.timers.reset();
    assert.equal(appliedNow.statusCode, 200, appliedNow.body);
    const saved = await pool.query("SELECT now(), updated_at FROM policies WHERE wallet_id = $1", [wallet.id]);
    const databaseNow = saved.rows[0].now.getTime();
    assert.ok(Math.abs(saved.rows[0].updated_at.getTime() - databaseNow) < 60_000);
    await legacyChange(pool, wallet.id, 2, { ...wider, maxTxUsd: 90 }, databaseNow);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + day + 60_000 });
    const applied = await applyDueChanges(pool);
    t.mock.timers.reset();
    assert.equal(applied, 0);
    assert.equal((await pool.query("SELECT 1 FROM policy_changes WHERE status = 'pending'")).rows.length, 1);
  } finally {
    t.mock.timers.reset();
    await drop();
  }
});

test("reading the pending change, which runs the sweep, is rate limited", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, user, wallet, drop } = await harness();
  try {
    const read = () => app.inject({ method: "GET", url: `/api/wallets/${wallet.id}/policy/pending`, headers: user.headers });
    for (let index = 0; index < 30; index += 1) assert.equal((await read()).statusCode, 200);
    const limited = await read();
    assert.equal(limited.statusCode, 429);
    assert.deepEqual(limited.json(), { error: "rate_limit" });
  } finally {
    await drop();
  }
});

test("a chain this build dropped from a stored policy still reads, a narrowing applies at once, and a widening still needs a passkey", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, wallet, approve, put, advance, now, drop } = await harness();
  const addDropped = (table: "policies" | "policy_changes", tokens: unknown = null) =>
    pool.query(`UPDATE ${table} SET document = document || jsonb_build_object('chains', (document->'chains') || '["dogechain"]'::jsonb, 'tokenAllowlist', $1::jsonb)`, [JSON.stringify(tokens)]);
  try {
    await addDropped("policies");
    const narrowed = await put({ baseVersion: 1, document: { ...DEFAULT_POLICY, maxTxUsd: 10 } });
    assert.deepEqual(narrowed.json(), { status: "applied", version: 2 });

    await addDropped("policies", [{ chain: "dogechain", address: "0x2222222222222222222222222222222222222222" }]);
    assert.equal((await put({ baseVersion: 2, document: { ...DEFAULT_POLICY, maxTxUsd: 10 } })).statusCode, 428);
    const wider = { ...DEFAULT_POLICY, maxTxUsd: 40, tokenAllowlist: [] };
    assert.equal((await put({ baseVersion: 2, document: wider })).statusCode, 428);
    const applied = await put({ baseVersion: 2, document: wider, assertion: await approve(widenAction(wallet.id, 2, wider)) });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.deepEqual(applied.json(), { status: "applied", version: 3 });

    await legacyChange(pool, wallet.id, 3, { ...wider, maxTxUsd: 60 }, now());
    advance(LEGACY_DELAY_MS - 60_000);
    assert.equal(await applyDueChanges(pool, now()), 0);
    await addDropped("policy_changes", []);
    const pending = await app.inject({ method: "GET", url: `/api/wallets/${wallet.id}/policy/pending`, headers: user.headers });
    assert.equal(pending.statusCode, 200, pending.body);
    assert.deepEqual(pending.json().pending.document.chains, DEFAULT_POLICY.chains);

    advance(120_000);
    assert.equal(await applyDueChanges(pool, now()), 1);
    const listed = (await app.inject({ method: "GET", url: "/api/wallets", headers: user.headers })).json().wallets[0];
    assert.deepEqual([listed.policyVersion, listed.policy.maxTxUsd, listed.policy.chains], [4, 60, DEFAULT_POLICY.chains]);
  } finally {
    await drop();
  }
});

test("a new wallet lets agents trade inside its USD caps with no owner approval until the owner sets a threshold", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, user, drop } = await harness();
  try {
    const listed = (await app.inject({ method: "GET", url: "/api/wallets", headers: user.headers })).json().wallets[0];
    assert.equal(listed.policy.approvalAboveUsd, null);
    assert.equal(listed.policy.maxTxUsd, 50);
    assert.equal(listed.policy.dailyUsd, 100);
  } finally {
    await drop();
  }
});

test("new wallets start with every advertised network without expanding an older policy", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, user, wallet, put, drop } = await harness();
  try {
    const meta = await app.inject({ method: "GET", url: "/api/meta" });
    assert.equal(meta.statusCode, 200);
    const { hostedChains } = meta.json<{ hostedChains: string[] }>();
    assert.ok(Array.isArray(hostedChains));
    assert.ok(!hostedChains.includes("blast"));
    assert.deepEqual(hostedChains, DEFAULT_POLICY.chains);
    assert.deepEqual(wallet.policy.chains, hostedChains);
    assert.equal(wallet.live, false);
    const previous = { ...DEFAULT_POLICY, chains: ["base", "arbitrum", "solana"] };
    assert.equal((await put({ baseVersion: 1, document: previous })).json().status, "applied");
    const created = await app.inject({ method: "POST", url: "/api/wallets", headers: user.headers, payload: { label: "second", level: "self_hosted", actions: ["transfer"] } });
    assert.equal(created.statusCode, 201);
    assert.deepEqual(created.json().policy.chains, hostedChains);
    assert.deepEqual(created.json().policy.actions, ["transfer"]);
    assert.equal(created.json().live, false);
    const listed = (await app.inject({ method: "GET", url: "/api/wallets", headers: user.headers })).json().wallets;
    assert.deepEqual(listed.find((entry: { id: string }) => entry.id === wallet.id).policy.chains, previous.chains);
    assert.deepEqual(listed.find((entry: { id: string }) => entry.id === created.json().id).policy.chains, hostedChains);
    assert.equal((await put({ baseVersion: 2, document: DEFAULT_POLICY })).statusCode, 428);
  } finally {
    await drop();
  }
});

test("only the owner can widen agent limits with a passkey for this agent and change", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, wallet, approve, drop } = await harness();
  try {
    const initial: AgentLimits = { chains: ["base", "arbitrum"], actions: ["swap"], maxTxUsd: 20, dailyUsd: 40 };
    const create = async (name: string) => {
      const agent = await createAgent(pool, { accountId: user.accountId, walletId: wallet.id, name, limits: initial });
      if ("refused" in agent) throw new Error(agent.refused);
      return agent;
    };
    const { agentId } = await create("bot");
    const url = `/api/agents/${agentId}/limits`;
    const edit = (limits: AgentLimits, assertion?: unknown) =>
      app.inject({ method: "PUT", url, headers: user.headers, payload: { limits, assertion } });
    const current = async () => {
      const response = await app.inject({ method: "GET", url: `/api/wallets/${wallet.id}/agents`, headers: user.headers });
      return response.json().agents.find((agent: { id: string }) => agent.id === agentId).limits;
    };
    const lower = { ...initial, chains: ["base"], maxTxUsd: 10, dailyUsd: 30 };
    assert.equal((await edit(lower)).statusCode, 200);
    assert.deepEqual(await current(), lower);

    for (const change of [{ chains: initial.chains }, { maxTxUsd: 11 }, { dailyUsd: 31 }]) {
      assert.equal((await edit({ ...lower, ...change })).statusCode, 428);
    }
    const action = { kind: "agent.limits", agentId, limits: initial };
    const sibling = await create("sibling");
    assert.equal((await edit(initial, await approve({ ...action, agentId: sibling.agentId }))).statusCode, 403);
    assert.equal((await edit({ ...initial, dailyUsd: 41 }, await approve(action))).statusCode, 403);
    const outside = { ...initial, dailyUsd: DEFAULT_POLICY.dailyUsd + 1 };
    assert.equal((await edit(outside, await approve({ ...action, limits: outside }))).statusCode, 400);
    assert.deepEqual(await current(), lower);

    const assertion = await approve(action);
    assert.equal((await edit(initial, assertion)).statusCode, 200);
    assert.deepEqual(await current(), initial);
    assert.equal((await edit(lower)).statusCode, 200);
    assert.equal((await edit(initial, assertion)).statusCode, 403);
    assert.deepEqual(await current(), lower);
  } finally {
    await drop();
  }
});

test("agent credentials and another owner cannot edit limits through the dashboard", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, pool, user, wallet, drop } = await harness();
  try {
    const limits: AgentLimits = { chains: ["base"], actions: ["swap"], maxTxUsd: 10, dailyUsd: 20 };
    const agent = await createAgent(pool, { accountId: user.accountId, walletId: wallet.id, name: "bot", limits });
    if ("refused" in agent) throw new Error(agent.refused);
    const url = `/api/agents/${agent.agentId}/limits`;
    const payload = { limits: { ...limits, dailyUsd: 30 } };
    const bearer = await app.inject({ method: "PUT", url, headers: { authorization: `Bearer ${agent.apiKey}`, origin: RP.origin }, payload });
    assert.equal(bearer.statusCode, 401);
    const other = await signedInAccount(pool);
    assert.equal((await app.inject({ method: "PUT", url, headers: other.headers, payload })).statusCode, 404);
    const context = await authenticateApiKey(pool, agent.apiKey);
    assert.ok(context && "limits" in context);
    assert.deepEqual(context.limits, limits);
  } finally {
    await drop();
  }
});

async function liveHarness(killSwitch = false) {
  const state = await harness({ killSwitch });
  const { app, user, wallet, approve, pool } = state;
  const activate = () => pool.query(
    "UPDATE wallets SET status = 'active', turnkey_sub_org_id = 'org', turnkey_wallet_id = 'managed', turnkey_delegate_user_id = 'delegate', root_credential_id = (SELECT credential_id FROM passkeys) WHERE id = $1",
    [wallet.id],
  );
  const change = async (live: boolean, walletId = wallet.id, approvedLive = live, approvedId = walletId) => app.inject({
    method: "PUT", url: `/api/wallets/${walletId}/live`, headers: user.headers,
    payload: { live, assertion: await approve({ kind: "wallet.live", walletId: approvedId, live: approvedLive }) },
  });
  const current = async () => (await pool.query("SELECT live FROM wallets WHERE id = $1", [wallet.id])).rows[0].live;
  return { ...state, activate, change, current };
}

test("only the owner can change live mode with a passkey for that wallet and state", { skip: !TEST_DATABASE_URL }, async () => {
  const { app, user, wallet, pool, change, activate, current, drop } = await liveHarness();
  try {
    await activate();
    const other = await signedInAccount(pool);
    const foreign = (await app.inject({ method: "POST", url: "/api/wallets", headers: other.headers, payload: { label: "other", level: "enclave" } })).json();
    const url = `/api/wallets/${wallet.id}/live`;
    assert.equal((await app.inject({ method: "PUT", url, headers: { origin: RP.origin }, payload: { live: true } })).statusCode, 401);
    assert.equal((await app.inject({ method: "PUT", url, headers: user.headers, payload: { live: true } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/api/wallets", headers: user.headers, payload: { label: "other", level: "enclave", live: true } })).statusCode, 400);
    assert.equal((await change(true, foreign.id)).statusCode, 404);
    assert.equal((await change(true, wallet.id, false)).statusCode, 403);
    assert.equal((await change(true, wallet.id, true, foreign.id)).statusCode, 403);
    assert.equal(await current(), false);
    assert.deepEqual((await change(true)).json(), { live: true });
    await app.inject({ method: "POST", url: `/api/wallets/${wallet.id}/freeze`, headers: user.headers, payload: {} });
    assert.equal(await current(), true);
    await pool.query(CONTROL_SCHEMA);
    await pool.query("INSERT INTO control_flags VALUES ('kill_switch', true)");
    assert.deepEqual((await change(false)).json(), { live: false });
    assert.equal(await current(), false);
    const events = await pool.query("SELECT action FROM audit_events WHERE wallet_id = $1 AND actor = 'user' AND action IN ('wallet.live', 'wallet.offline') ORDER BY action", [wallet.id]);
    assert.deepEqual(events.rows, [{ action: "wallet.live" }, { action: "wallet.offline" }]);
  } finally {
    await drop();
  }
});

test("go-live requires an active enclave and a clear database switch, archived wallets reject both directions", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, change, activate, current, drop } = await liveHarness();
  try {
    assert.equal((await change(true)).json().error, "wallet_not_ready");
    await pool.query("UPDATE wallets SET status = 'frozen'");
    assert.equal((await change(true)).json().error, "wallet_not_ready");
    await pool.query("UPDATE wallets SET status = 'active', level = 'self_hosted'");
    assert.equal((await change(true)).json().error, "wallet_not_ready");
    await pool.query("UPDATE wallets SET status = 'pending', level = 'enclave'");
    await activate();
    await pool.query(CONTROL_SCHEMA);
    await pool.query("INSERT INTO control_flags VALUES ('kill_switch', true)");
    assert.equal((await change(true)).json().error, "kill_switch");
    await pool.query("UPDATE wallets SET status = 'archived'");
    assert.equal((await change(true)).statusCode, 404);
    assert.equal((await change(false)).statusCode, 404);
    assert.equal(await current(), false);
  } finally {
    await drop();
  }
});

test("the gateway environment switch blocks go-live without an executor table", { skip: !TEST_DATABASE_URL }, async () => {
  const { change, activate, current, drop } = await liveHarness(true);
  try {
    await activate();
    assert.equal((await change(true)).json().error, "kill_switch");
    assert.equal(await current(), false);
  } finally {
    await drop();
  }
});

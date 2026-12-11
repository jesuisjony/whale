import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import pg from "pg";
import { loadMigrations, MIGRATIONS_DIR, migrate } from "../src/db/migrate.js";
import { buildGateway } from "../src/gateway/app.js";
import { pkceChallenge, randomToken } from "../src/gateway/google.js";
import { createWallet } from "../src/gateway/wallets.js";
import { gatewayConfig, ORIGIN, signedInAccount } from "./gateway-fixtures.js";
import { migratedSchema, TEST_DATABASE_URL } from "./pg-schema.js";
import { softAuthenticator } from "./webauthn-fixtures.js";

const REDIRECT = "http://127.0.0.1:33418/callback";
const CIMD = "https://client.example/oauth/metadata.json";
const LIMITS = { chains: ["base"], actions: ["swap"], maxTxUsd: 20, dailyUsd: 40 };
const RP = { rpId: "whale.example", origin: ORIGIN };
const skip = !TEST_DATABASE_URL;

test("each agent sign-in path records signInMethod, exposes it on the Agents API without secrets, and isolates accounts", { skip }, async () => {
  const { pool, drop } = await migratedSchema();
  const fetchDocument = async (url: string) => {
    if (url !== CIMD) throw new Error("unexpected metadata url");
    return JSON.stringify({ client_id: CIMD, client_name: "Grok", redirect_uris: [REDIRECT] });
  };
  const app = await buildGateway({ config: gatewayConfig(), pool, logger: false, keys: { key: async () => null }, fetchDocument, executor: null });
  try {
    const owner = await signedInAccount(pool);
    const stranger = await signedInAccount(pool);
    const created = await createWallet(pool, owner.accountId, { label: "Trading", level: "enclave" });
    const walletId = "walletId" in created ? created.walletId : "";
    const strangerWallet = await createWallet(pool, stranger.accountId, { label: "Other", level: "enclave" });
    const strangerWalletId = "walletId" in strangerWallet ? strangerWallet.walletId : "";

    const authenticator = softAuthenticator(RP);
    const regOpts = (await app.inject({ method: "POST", url: "/api/passkeys/options", headers: owner.headers, payload: {} })).json();
    assert.equal(
      (await app.inject({ method: "POST", url: "/api/passkeys", headers: owner.headers, payload: { credential: authenticator.register(regOpts.challenge), label: "Laptop" } })).statusCode,
      201,
    );
    const signInOpts = (await app.inject({ method: "POST", url: "/auth/passkey/options", headers: { origin: ORIGIN }, payload: {} })).json();
    const assertion = authenticator.assert(signInOpts.challenge);
    const passkeyReply = await app.inject({
      method: "POST",
      url: "/auth/passkey",
      headers: { origin: ORIGIN },
      payload: { credential: { ...assertion, response: { ...assertion.response, userHandle: regOpts.user.id } } },
    });
    assert.equal(passkeyReply.statusCode, 204);
    const cookieMatch = /__Host-whale_session=([^;]+);/.exec(String(passkeyReply.headers["set-cookie"]));
    assert.ok(cookieMatch);
    const passkeyHeaders = { cookie: `__Host-whale_session=${cookieMatch[1]}`, origin: ORIGIN };

    const apiKeyCreated = await app.inject({ method: "POST", url: `/api/wallets/${walletId}/agents`, headers: passkeyHeaders, payload: { name: "price-bot", limits: LIMITS } });
    assert.equal(apiKeyCreated.statusCode, 201);
    const apiKeySecret = apiKeyCreated.json().apiKey as string;

    const registered = await app.inject({ method: "POST", url: "/oauth/register", payload: { client_name: "Claude Code", redirect_uris: [REDIRECT] } });
    assert.equal(registered.statusCode, 201);
    const dcrClientId = registered.json().client_id as string;
    const approveOAuth = async (clientId: string, name: string) => {
      const verifier = randomToken(48);
      const query = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: pkceChallenge(verifier),
        code_challenge_method: "S256",
        state: "st-1",
        resource: `${ORIGIN}/mcp`,
      });
      const auth = await app.inject({ method: "GET", url: `/oauth/authorize?${query}` });
      assert.equal(auth.statusCode, 302);
      const requestId = new URL(String(auth.headers.location), ORIGIN).searchParams.get("request") as string;
      const approved = await app.inject({ method: "POST", url: `/api/oauth/requests/${requestId}/approve`, headers: passkeyHeaders, payload: { walletId, name, limits: LIMITS } });
      assert.equal(approved.statusCode, 200);
    };
    await approveOAuth(dcrClientId, "claude-code on my-laptop");
    await approveOAuth(CIMD, "grok");

    const deviceStart = await app.inject({
      method: "POST",
      url: "/oauth/device_authorization",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ client_id: "whale-cli", device_name: "vps-01" }).toString(),
    });
    assert.equal(deviceStart.statusCode, 200);
    const userCode = deviceStart.json().user_code as string;
    const deviceCode = deviceStart.json().device_code as string;
    const deviceApprove = await app.inject({ method: "POST", url: `/api/device/${userCode}/approve`, headers: passkeyHeaders, payload: { walletId, name: "vps-01", limits: LIMITS } });
    assert.equal(deviceApprove.statusCode, 200);

    const listed = await app.inject({ method: "GET", url: `/api/wallets/${walletId}/agents`, headers: passkeyHeaders });
    assert.equal(listed.statusCode, 200);
    const bodyText = listed.body;
    assert.equal(bodyText.includes(apiKeySecret), false);
    assert.equal(bodyText.includes(deviceCode), false);

    const agents = listed.json().agents as { name: string; signInMethod: string; keyPrefixes: string[] }[];
    assert.deepEqual(
      agents.map((agent) => [agent.name, agent.signInMethod, agent.keyPrefixes.length]),
      [
        ["price-bot", "api_key", 1],
        ["claude-code on my-laptop", "oauth", 0],
        ["grok", "oauth", 0],
        ["vps-01", "device_code", 0],
      ],
    );

    assert.equal((await app.inject({ method: "GET", url: `/api/wallets/${walletId}/agents`, headers: stranger.headers })).statusCode, 404);
    assert.deepEqual((await app.inject({ method: "GET", url: `/api/wallets/${strangerWalletId}/agents`, headers: stranger.headers })).json(), { agents: [] });

    await assert.rejects(
      pool.query("INSERT INTO agents (account_id, wallet_id, name, limits, oauth_client_id, sign_in_method) VALUES ($1, $2, 'bad', $3, NULL, 'unknown')", [
        owner.accountId,
        walletId,
        JSON.stringify(LIMITS),
      ]),
    );
    await assert.rejects(
      pool.query("INSERT INTO agents (account_id, wallet_id, name, limits, oauth_client_id, sign_in_method) VALUES ($1, $2, 'mismatch', $3, $4, 'api_key')", [
        owner.accountId,
        walletId,
        JSON.stringify(LIMITS),
        dcrClientId,
      ]),
    );
    await assert.rejects(
      pool.query("INSERT INTO agents (account_id, wallet_id, name, limits, oauth_client_id, sign_in_method) VALUES ($1, $2, 'missing-client', $3, NULL, 'oauth')", [
        owner.accountId,
        walletId,
        JSON.stringify(LIMITS),
      ]),
    );
  } finally {
    await app.close();
    await drop();
  }
});

test("migration 0012 backfills sign_in_method for existing api_key, oauth, and device_code agents", { skip }, async () => {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();

  const tempDir = mkdtempSync(path.join(tmpdir(), "whale-mig12-"));
  const config = { connectionString: TEST_DATABASE_URL, options: `-c search_path=${schema}` };
  const pool = new pg.Pool({ ...config, max: 2 });
  try {
    const all = loadMigrations(MIGRATIONS_DIR);
    for (const migration of all.filter((entry) => entry.version < 12)) {
      const file = `${String(migration.version).padStart(4, "0")}_${migration.name}.sql`;
      copyFileSync(path.join(MIGRATIONS_DIR, file), path.join(tempDir, file));
    }
    await migrate(config, tempDir);

    const accountId = (await pool.query<{ id: string }>("INSERT INTO accounts DEFAULT VALUES RETURNING id")).rows[0]?.id as string;
    const walletId = (await pool.query<{ id: string }>("INSERT INTO wallets (account_id, label, level) VALUES ($1, 'main', 'enclave') RETURNING id", [accountId])).rows[0]?.id as string;
    await pool.query("INSERT INTO oauth_clients (id, kind, name, redirect_uris) VALUES ('dcr_legacy', 'registered', 'Claude', ARRAY['http://127.0.0.1/cb'])");
    await pool.query("INSERT INTO oauth_clients (id, kind, name, redirect_uris) VALUES ('https://client.example/meta.json', 'metadata_document', 'Grok', ARRAY['http://127.0.0.1/cb'])");
    await pool.query("INSERT INTO oauth_clients (id, kind, name, redirect_uris) VALUES ('whale-cli', 'device', 'Whale CLI', '{}')");

    const limits = JSON.stringify(LIMITS);
    await pool.query("INSERT INTO agents (account_id, wallet_id, name, limits, oauth_client_id) VALUES ($1, $2, 'legacy-key', $3, NULL)", [accountId, walletId, limits]);
    await pool.query("INSERT INTO agents (account_id, wallet_id, name, limits, oauth_client_id) VALUES ($1, $2, 'legacy-dcr', $3, 'dcr_legacy')", [accountId, walletId, limits]);
    await pool.query("INSERT INTO agents (account_id, wallet_id, name, limits, oauth_client_id) VALUES ($1, $2, 'legacy-cimd', $3, 'https://client.example/meta.json')", [accountId, walletId, limits]);
    await pool.query("INSERT INTO agents (account_id, wallet_id, name, limits, oauth_client_id) VALUES ($1, $2, 'legacy-device', $3, 'whale-cli')", [accountId, walletId, limits]);

    await migrate(config, MIGRATIONS_DIR);

    const rows = await pool.query<{ name: string; sign_in_method: string }>("SELECT name, sign_in_method FROM agents ORDER BY name");
    assert.deepEqual(
      rows.rows.map((row) => [row.name, row.sign_in_method]),
      [
        ["legacy-cimd", "oauth"],
        ["legacy-dcr", "oauth"],
        ["legacy-device", "device_code"],
        ["legacy-key", "api_key"],
      ],
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  }
});

import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildGateway } from "../src/gateway/app.js";
import { createWallet } from "../src/gateway/wallets.js";
import { createBridge } from "../src/hosted-client.js";
import { login, logout, whoami, writeCredentials } from "../src/login.js";
import { oauthAuth } from "../src/stdio-oauth.js";
import { readWithMode } from "./fixtures.js";
import { gatewayConfig, ORIGIN, signedInAccount } from "./gateway-fixtures.js";
import { migratedSchema, TEST_DATABASE_URL } from "./pg-schema.js";

const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const LIMITS = { chains: ["base"], actions: ["swap"], maxTxUsd: 20, dailyUsd: 40 };
const skip = !TEST_DATABASE_URL;

async function harness() {
  const { pool, drop } = await migratedSchema();
  let clock = Date.now();
  const app = await buildGateway({ config: gatewayConfig(), pool, logger: false, keys: { key: async () => null }, executor: null, now: () => clock });
  const user = await signedInAccount(pool);
  const created = await createWallet(pool, user.accountId, { label: "main", level: "enclave" });
  const walletId = "walletId" in created ? created.walletId : "";
  const form = (url: string, fields: Record<string, string>) =>
    app.inject({ method: "POST", url, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(fields).toString() });
  const start = async (fields: Record<string, string> = {}) => (await form("/oauth/device_authorization", { client_id: "whale-cli", device_name: "vps-01", ...fields })).json();
  const poll = (deviceCode: string, clientId = "whale-cli") => form("/oauth/token", { grant_type: GRANT, device_code: deviceCode, client_id: clientId });
  const approve = (code: string, headers = user.headers, walletOf = walletId) =>
    app.inject({ method: "POST", url: `/api/device/${code}/approve`, headers, payload: { walletId: walletOf, name: "vps-01", limits: LIMITS } });
  const mcp = (token: string) => app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  const advance = (ms: number) => (clock += ms);
  return { app, pool, user, walletId, form, start, poll, approve, mcp, advance, drop: async () => (await app.close(), await drop()) };
}

test("device login: discovery, pending, slow_down, approval, one redemption, MCP, refresh, and replay revocation", { skip }, async () => {
  const { app, pool, user, walletId, start, poll, approve, mcp, advance, form, drop } = await harness();
  try {
    const meta = (await app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" })).json();
    assert.equal(meta.device_authorization_endpoint, `${ORIGIN}/oauth/device_authorization`);
    assert.ok(meta.grant_types_supported.includes(GRANT));

    const started = await start();
    assert.match(started.user_code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    assert.equal(started.verification_uri, `${ORIGIN}/device`);
    assert.equal(started.verification_uri_complete, `${ORIGIN}/device?code=${started.user_code}`);
    assert.deepEqual([started.expires_in, started.interval], [600, 5]);

    assert.equal((await poll(started.device_code)).json().error, "authorization_pending");
    assert.equal((await poll(started.device_code)).json().error, "slow_down");
    advance(10_000);
    assert.equal((await poll(started.device_code)).json().error, "authorization_pending");
    assert.equal((await poll(started.device_code, "dcr_other")).json().error, "invalid_client");

    assert.equal((await app.inject({ method: "GET", url: `/api/device/${started.user_code}` })).statusCode, 401);
    const typed = started.user_code.toLowerCase().replace("-", "");
    const shown = await app.inject({ method: "GET", url: `/api/device/${typed}`, headers: user.headers });
    assert.deepEqual([shown.statusCode, shown.json().client, shown.json().deviceName], [200, "Whale CLI", "vps-01"]);

    const outside = await app.inject({ method: "POST", url: `/api/device/${started.user_code}/approve`, headers: user.headers, payload: { walletId, name: "x", limits: { ...LIMITS, maxTxUsd: 1e9 } } });
    assert.equal(outside.statusCode, 400);
    assert.equal((await approve(started.user_code)).statusCode, 200);
    assert.equal((await approve(started.user_code)).statusCode, 404);

    const granted = await poll(started.device_code);
    assert.equal(granted.statusCode, 200);
    assert.equal(granted.headers["cache-control"], "no-store");
    const pair = granted.json();
    assert.match(pair.access_token, /^wat_/);
    assert.equal((await mcp(pair.access_token)).statusCode, 200);

    const refreshed = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: pair.refresh_token, client_id: "whale-cli" });
    assert.equal(refreshed.statusCode, 200);
    const next = refreshed.json();
    assert.equal((await mcp(next.access_token)).statusCode, 200);

    assert.equal((await poll(started.device_code)).json().error, "invalid_grant");
    assert.equal((await mcp(next.access_token)).statusCode, 401);

    const audit = await pool.query<{ detail: { client: string } }>("SELECT detail FROM audit_events WHERE action = 'agent.connected'");
    assert.equal(audit.rows[0]?.detail.client, "Whale CLI on vps-01");
  } finally {
    await drop();
  }
});

test("device login refuses a denied, expired, foreign, or frozen approval, and the CLI client cannot use the code flow", { skip }, async () => {
  const { app, pool, start, poll, approve, advance, drop } = await harness();
  try {
    assert.equal((await start({ client_id: "dcr_someone" })).error, "invalid_client");
    assert.equal((await start({ scope: "admin" })).error, "invalid_scope");
    const odd = await start({ device_name: "bad\nname" });
    const oddCode = odd.user_code.replace("-", "");
    assert.equal((await pool.query("SELECT device_name FROM device_requests WHERE user_code = $1", [oddCode])).rows[0]?.device_name, "unnamed device");

    const denied = await start();
    const owner = await signedInAccount(pool);
    const other = await signedInAccount(pool);
    const otherWallet = await createWallet(pool, other.accountId, { label: "theirs", level: "enclave" });
    assert.equal((await approve(denied.user_code, owner.headers, "walletId" in otherWallet ? otherWallet.walletId : "")).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: `/api/device/${denied.user_code}/deny`, headers: owner.headers, payload: {} })).statusCode, 200);
    assert.equal((await poll(denied.device_code)).json().error, "access_denied");

    const frozen = await start();
    const { walletId } = await pool.query<{ id: string }>("UPDATE wallets SET status = 'frozen' RETURNING id").then((result) => ({ walletId: result.rows[0]?.id as string }));
    assert.equal((await approve(frozen.user_code, undefined, walletId)).json().error, "wallet_frozen");
    assert.equal((await poll(frozen.device_code)).json().error, "authorization_pending");

    const late = await start();
    advance(10 * 60 * 1000 + 1);
    assert.equal((await poll(late.device_code)).json().error, "expired_token");
    assert.equal((await approve(late.user_code)).statusCode, 404);

    const authorize = await app.inject({ method: "GET", url: "/oauth/authorize?response_type=code&client_id=whale-cli&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fcb&code_challenge_method=S256&code_challenge=" + "a".repeat(43) });
    assert.equal(authorize.json().error, "invalid_client");
  } finally {
    await drop();
  }
});

test("`whale login` against a live gateway prints the code, stores tokens 0600, never prints a token, and the stdio forwarder refreshes them", { skip }, async () => {
  const { app, approve, drop } = await harness();
  try {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const dir = await mkdtemp(path.join(tmpdir(), "whale-login-"));
    const credentialsPath = path.join(dir, "whale", "credentials");
    const printed: string[] = [];
    let approved = false;
    const credentials = await login({
      gatewayUrl: address,
      deviceName: "vps-01",
      credentialsPath,
      write: (line) => printed.push(line),
      sleep: async () => {
        const code = /\n {2}([A-Z]{4}-[A-Z]{4})\n/.exec(printed.join(""))?.[1];
        if (code && !approved) approved = (await approve(code)).statusCode === 200;
      },
    });
    assert.ok(approved);
    const { mode, json: stored } = await readWithMode(credentialsPath);
    assert.equal(mode, 0o600);
    assert.equal((await stat(path.dirname(credentialsPath))).mode & 0o777, 0o700);
    assert.deepEqual([stored.gateway, stored.clientId, stored.accessToken], [address, "whale-cli", credentials.accessToken]);
    const output = printed.join("");
    assert.match(output, new RegExp(`${ORIGIN}/device`));
    assert.ok(!output.includes(credentials.accessToken) && !output.includes(credentials.refreshToken));

    await writeCredentials(credentialsPath, { ...credentials, accessExpiresAt: new Date(0).toISOString() });
    const forward = createBridge({ gatewayUrl: address, auth: oauthAuth({ gatewayUrl: address, credentialsPath, deviceName: "vps-01", log: (line) => printed.push(line) }) });
    const listed = (await forward({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as { result?: { tools: unknown[] } };
    assert.ok(listed.result?.tools.length, JSON.stringify(listed));
    const { mode: rotatedMode, json: rotated } = await readWithMode(credentialsPath);
    assert.equal(rotatedMode, 0o600);
    assert.notEqual(rotated.refreshToken, credentials.refreshToken);

    const whoPrinted: string[] = [];
    const identity = await whoami({ credentialsPath, write: (line) => whoPrinted.push(line) });
    assert.equal(identity.gateway, address);
    assert.equal(identity.wallet.label, "main");
    assert.equal(identity.agent.name, "vps-01");
    assert.equal(whoPrinted.join("").includes(rotated.accessToken as string), false);
    assert.equal(whoPrinted.join("").includes(rotated.refreshToken as string), false);

    const logoutPrinted: string[] = [];
    const loggedOut = await logout({ credentialsPath, write: (line) => logoutPrinted.push(line) });
    assert.deepEqual(loggedOut, { removed: true, revoked: true, gateway: address });
    await assert.rejects(stat(credentialsPath), { code: "ENOENT" });
    assert.equal(logoutPrinted.join("").includes(rotated.accessToken as string), false);
    assert.equal(logoutPrinted.join("").includes(rotated.refreshToken as string), false);
    assert.equal((await fetch(`${address}/oauth/whoami`, { headers: { authorization: `Bearer ${rotated.accessToken}` } })).status, 401);
  } finally {
    await drop();
  }
});

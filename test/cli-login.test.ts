import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { credentialsPath, login, logout, whoami, writeCredentials, type Credentials } from "../src/login.js";
import { readWithMode } from "./fixtures.js";

const DEVICE_CODE = "d".repeat(43);
const TOKENS = { access_token: "wat_0123456789abcdef_access", refresh_token: "wrt_0123456789abcdef_refresh", expires_in: 3600, token_type: "Bearer", scope: "wallet" };
const STARTED = {
  device_code: DEVICE_CODE,
  user_code: "WDJB-MJHT",
  verification_uri: "https://whale.example/device",
  verification_uri_complete: "https://whale.example/device?code=WDJB-MJHT",
  expires_in: 600,
  interval: 5,
};

function gateway(answers: Array<Record<string, unknown>>) {
  const posts: Array<{ url: string; body: URLSearchParams }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    posts.push({ url, body: new URLSearchParams(String(init.body)) });
    const answer = url.endsWith("/oauth/device_authorization") ? STARTED : (answers.shift() ?? { error: "authorization_pending" });
    return new Response(JSON.stringify(answer), { status: "error" in answer ? 400 : 200 });
  }) as typeof fetch;
  return { fetchImpl, posts };
}

async function tempPath(): Promise<string> {
  return path.join(await mkdtemp(path.join(tmpdir(), "whale-cli-login-")), "config", "credentials");
}

test("login polls at the gateway's interval, backs off on slow_down, and writes a 0600 file over a wider one", async () => {
  const { fetchImpl, posts } = gateway([{ error: "authorization_pending" }, { error: "slow_down" }, TOKENS]);
  const file = await tempPath();
  await login({ gatewayUrl: "https://whale.example", deviceName: "vps-01", credentialsPath: file, write: () => undefined, fetchImpl, sleep: async () => undefined });
  await writeFile(file, "{}", { mode: 0o644 });

  const waits: number[] = [];
  const printed: string[] = [];
  const again = gateway([{ error: "authorization_pending" }, { error: "slow_down" }, TOKENS]);
  let clock = 0;
  const stored = await login({
    gatewayUrl: "https://whale.example/",
    deviceName: "vps-01",
    credentialsPath: file,
    write: (line) => printed.push(line),
    fetchImpl: again.fetchImpl,
    sleep: async (ms) => void waits.push(ms),
    now: () => (clock += 1000),
  });

  assert.deepEqual(waits, [5000, 5000, 10000]);
  assert.equal(posts[0]?.url, "https://whale.example/oauth/device_authorization");
  assert.deepEqual([posts[0]?.body.get("client_id"), posts[0]?.body.get("device_name")], ["whale-cli", "vps-01"]);
  assert.equal(posts[1]?.body.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
  const { mode, json: onDisk } = await readWithMode(file);
  assert.equal(mode, 0o600);
  assert.deepEqual([onDisk.accessToken, onDisk.refreshToken, onDisk.clientId], [TOKENS.access_token, TOKENS.refresh_token, "whale-cli"]);
  assert.equal(stored.gateway, "https://whale.example");
  const output = printed.join("");
  assert.match(output, /WDJB-MJHT/);
  assert.match(output, /https:\/\/whale\.example\/device/);
  for (const secret of [DEVICE_CODE, TOKENS.access_token, TOKENS.refresh_token]) assert.ok(!output.includes(secret));
});

test("login stops on a denial or expiry with a fixed line, and writes nothing", async () => {
  const file = await tempPath();
  const denied = gateway([{ error: "access_denied", error_description: "attacker text wat_secret" }]);
  await assert.rejects(login({ gatewayUrl: "https://whale.example", deviceName: "x", credentialsPath: file, write: () => undefined, fetchImpl: denied.fetchImpl, sleep: async () => undefined }), /denied on the dashboard\.$/);
  const expired = gateway([{ error: "expired_token" }]);
  await assert.rejects(login({ gatewayUrl: "https://whale.example", deviceName: "x", credentialsPath: file, write: () => undefined, fetchImpl: expired.fetchImpl, sleep: async () => undefined }), /expired/);
  await assert.rejects(stat(file), { code: "ENOENT" });
  await assert.rejects(login({ gatewayUrl: "http://whale.example", deviceName: "x", credentialsPath: file, write: () => undefined, fetchImpl: denied.fetchImpl }), /https/);
});

test("credentials live under XDG_CONFIG_HOME, or WHALE_CREDENTIALS when set", () => {
  assert.equal(credentialsPath({ XDG_CONFIG_HOME: "/cfg" }), path.join("/cfg", "whale", "credentials"));
  assert.equal(credentialsPath({ WHALE_CREDENTIALS: "/x/creds", XDG_CONFIG_HOME: "/cfg" }), "/x/creds");
});

test("`cli.js login` with no gateway names the setting it needs", async () => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const env = { PATH: process.env.PATH ?? "", HOME: tmpdir() };
  const failed = await promisify(execFile)(process.execPath, [cli, "login"], { env }).then(
    () => null,
    (error: { code: number; stderr: string }) => error,
  );
  assert.equal(failed?.code, 1);
  assert.match(failed?.stderr ?? "", /WHALE_GATEWAY_URL or pass --gateway/);
});

async function writeSampleCredentials(file: string, overrides: Partial<Credentials> = {}): Promise<Credentials> {
  const credentials: Credentials = {
    version: 1,
    gateway: "https://whale.example",
    clientId: "whale-cli",
    accessToken: TOKENS.access_token,
    refreshToken: TOKENS.refresh_token,
    accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    ...overrides,
  };
  await writeCredentials(file, credentials);
  return credentials;
}

test("logout revokes the stored sign-in once at the gateway, deletes the file, and never prints a token", async () => {
  const file = await tempPath();
  await writeSampleCredentials(file);
  const calls: Array<{ url: string; method: string; body: URLSearchParams }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", body: new URLSearchParams(String(init.body ?? "")) });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  const printed: string[] = [];
  const result = await logout({ credentialsPath: file, write: (line) => printed.push(line), fetchImpl });
  assert.deepEqual(result, { removed: true, revoked: true, gateway: "https://whale.example" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://whale.example/oauth/revoke");
  assert.equal(calls[0]?.method, "POST");
  assert.equal(calls[0]?.body.get("token"), TOKENS.refresh_token);
  assert.equal(calls[0]?.body.get("token_type_hint"), "refresh_token");
  assert.equal(calls[0]?.body.get("client_id"), "whale-cli");
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.equal(await stat(`${file}.lock`).catch(() => null), null);
  const output = printed.join("");
  assert.match(output, /Revoked sign-in at https:\/\/whale\.example/);
  for (const secret of [DEVICE_CODE, TOKENS.access_token, TOKENS.refresh_token]) assert.equal(output.includes(secret), false);
});

test("logout deletes the credentials file and reports revoke failure when the gateway is unreachable or errors", async () => {
  const file = await tempPath();
  await writeSampleCredentials(file);
  const printed: string[] = [];
  const unreachable = (async () => {
    throw new Error(`connect ECONNREFUSED ${TOKENS.refresh_token}`);
  }) as typeof fetch;
  const result = await logout({ credentialsPath: file, write: (line) => printed.push(line), fetchImpl: unreachable });
  assert.deepEqual(result, { removed: true, revoked: false, gateway: "https://whale.example" });
  await assert.rejects(stat(file), { code: "ENOENT" });
  const output = printed.join("");
  assert.match(output, /revoke at https:\/\/whale\.example failed \(gateway unreachable\)/i);
  for (const secret of [DEVICE_CODE, TOKENS.access_token, TOKENS.refresh_token]) assert.equal(output.includes(secret), false);

  await writeSampleCredentials(file);
  const printedHttp: string[] = [];
  const failing = (async () => new Response("server error", { status: 503 })) as typeof fetch;
  const httpResult = await logout({ credentialsPath: file, write: (line) => printedHttp.push(line), fetchImpl: failing });
  assert.deepEqual(httpResult, { removed: true, revoked: false, gateway: "https://whale.example" });
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.match(printedHttp.join(""), /revoke at https:\/\/whale\.example failed \(HTTP 503\)/i);

  await writeFile(file, JSON.stringify({ refreshToken: TOKENS.refresh_token }), { mode: 0o600 });
  const printedCorrupt: string[] = [];
  const corruptResult = await logout({ credentialsPath: file, write: (line) => printedCorrupt.push(line), fetchImpl: failing });
  assert.deepEqual(corruptResult, { removed: true, revoked: false });
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.match(printedCorrupt.join(""), /revoke failed \(invalid credentials file\)/i);
  assert.equal(printedCorrupt.join("").includes(TOKENS.refresh_token), false);

  await writeSampleCredentials(file, { gateway: "http://10.0.0.8" });
  const printedBadUrl: string[] = [];
  let called = 0;
  const spy = (async () => {
    called += 1;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const badUrlResult = await logout({ credentialsPath: file, write: (line) => printedBadUrl.push(line), fetchImpl: spy });
  assert.deepEqual(badUrlResult, { removed: true, revoked: false });
  assert.equal(called, 0);
  await assert.rejects(stat(file), { code: "ENOENT" });
  assert.match(printedBadUrl.join(""), /revoke failed \(invalid gateway URL\)/i);
});

test("logout with no credentials file reports not signed in cleanly", async () => {
  const file = await tempPath();
  const printed: string[] = [];
  const result = await logout({ credentialsPath: file, write: (line) => printed.push(line) });
  assert.deepEqual(result, { removed: false, revoked: false });
  assert.match(printed.join(""), /Not signed in/);
});

test("whoami prints gateway, wallet, agent name, and expiry, refreshes when expiring, and never prints a token", async () => {
  const file = await tempPath();
  const rotatedAccess = "wat_aaaaaaaaaaaaaaaa_rotated";
  const rotatedRefresh = "wrt_fedcba9876543210_rotated";
  await writeSampleCredentials(file, { accessExpiresAt: new Date(1000).toISOString() });
  const seenAuth: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/oauth/token")) {
      return new Response(JSON.stringify({ access_token: rotatedAccess, refresh_token: rotatedRefresh, expires_in: 3600, token_type: "Bearer" }), { status: 200 });
    }
    seenAuth.push(new Headers(init.headers).get("authorization") ?? "");
    return new Response(JSON.stringify({ agent: { id: "agent-1", name: "vps-01" }, wallet: { id: "wallet-1", label: "main", status: "active" } }), { status: 200 });
  }) as typeof fetch;

  const printed: string[] = [];
  const now = 1_700_000_000_000;
  const result = await whoami({ credentialsPath: file, write: (line) => printed.push(line), fetchImpl, now: () => now });
  assert.equal(result.gateway, "https://whale.example");
  assert.equal(result.wallet.label, "main");
  assert.equal(result.agent.name, "vps-01");
  assert.equal(result.accessExpiresAt, new Date(now + 3600_000).toISOString());
  assert.deepEqual(seenAuth, [`Bearer ${rotatedAccess}`]);
  const { mode, json } = await readWithMode(file);
  assert.equal(mode, 0o600);
  assert.equal(json.refreshToken, rotatedRefresh);
  const output = printed.join("");
  assert.match(output, /gateway: https:\/\/whale\.example/);
  assert.match(output, /wallet: main \(wallet-1\)/);
  assert.match(output, /agent: vps-01/);
  assert.match(output, new RegExp(`access expires: ${result.accessExpiresAt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  for (const secret of [DEVICE_CODE, TOKENS.access_token, TOKENS.refresh_token, rotatedAccess, rotatedRefresh]) {
    assert.equal(output.includes(secret), false);
  }

  const echoing = (async () =>
    new Response(JSON.stringify({ agent: { id: "a1", name: rotatedAccess }, wallet: { id: "w1", label: "main" } }), { status: 200 })) as typeof fetch;
  const leaked: string[] = [];
  await assert.rejects(whoami({ credentialsPath: file, write: (line) => leaked.push(line), fetchImpl: echoing, now: () => now }), /unsafe whoami response/);
  assert.deepEqual(leaked, []);
});

test("whoami and logout wait for the same credentials.lock as the forwarder", async () => {
  const file = await tempPath();
  await writeSampleCredentials(file, { accessExpiresAt: new Date(1000).toISOString() });
  const lock = `${file}.lock`;
  await (await open(lock, "wx", 0o600)).close();
  const rotatedAccess = "wat_bbbbbbbbbbbbbbbb_forwarder";
  const now = 1_700_000_000_000;
  let waited = 0;
  const sleep = async () => {
    waited += 1;
    if (waited === 1) {
      await writeSampleCredentials(file, { accessToken: rotatedAccess, accessExpiresAt: new Date(now + 3600_000).toISOString() });
      await rm(lock, { force: true });
    }
  };
  let refreshes = 0;
  const seenAuth: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/oauth/token")) {
      refreshes += 1;
      return new Response("{}", { status: 500 });
    }
    if (url.endsWith("/oauth/whoami")) {
      seenAuth.push(new Headers(init.headers).get("authorization") ?? "");
      return new Response(JSON.stringify({ agent: { id: "a1", name: "vps-01" }, wallet: { id: "w1", label: "main" } }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  await whoami({ credentialsPath: file, write: () => undefined, fetchImpl, sleep, now: () => now });
  assert.equal(waited, 1);
  assert.equal(refreshes, 0);
  assert.deepEqual(seenAuth, [`Bearer ${rotatedAccess}`]);

  await (await open(lock, "wx", 0o600)).close();
  waited = 0;
  await logout({
    credentialsPath: file,
    write: () => undefined,
    fetchImpl,
    sleep: async () => {
      waited += 1;
      if (waited === 1) await rm(lock, { force: true });
    },
  });
  assert.equal(waited, 1);
});

test("`cli.js whoami` with no credentials exits non-zero with a clear message", async () => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const file = await tempPath();
  const env = { PATH: process.env.PATH ?? "", HOME: tmpdir(), WHALE_CREDENTIALS: file };
  const failed = await promisify(execFile)(process.execPath, [cli, "whoami"], { env }).then(
    () => null,
    (error: { code: number; stderr: string }) => error,
  );
  assert.equal(failed?.code, 1);
  assert.match(failed?.stderr ?? "", /not signed in/i);
});

test("`cli.js whoami` and `cli.js logout` work end-to-end and never print tokens", async () => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const file = await tempPath();
  let revokes = 0;
  const server = createServer((request, response) => {
    if (request.url === "/oauth/whoami" && request.method === "GET") {
      response.setHeader("content-type", "application/json").end(JSON.stringify({ agent: { id: "a1", name: "build-box" }, wallet: { id: "w1", label: "treasury", status: "active" } }));
      return;
    }
    if (request.url === "/oauth/revoke" && request.method === "POST") {
      revokes += 1;
      response.setHeader("content-type", "application/json").end("{}");
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await writeSampleCredentials(file, { gateway: origin });
    const env = { PATH: process.env.PATH ?? "", HOME: tmpdir(), WHALE_CREDENTIALS: file };
    const who = await promisify(execFile)(process.execPath, [cli, "whoami"], { env });
    assert.match(who.stdout, new RegExp(`gateway: ${origin}`));
    assert.match(who.stdout, /wallet: treasury \(w1\)/);
    assert.match(who.stdout, /agent: build-box/);
    assert.match(who.stdout, /access expires: /);
    for (const secret of [DEVICE_CODE, TOKENS.access_token, TOKENS.refresh_token]) {
      assert.equal((who.stdout + who.stderr).includes(secret), false);
    }

    const out = await promisify(execFile)(process.execPath, [cli, "logout"], { env });
    assert.equal(revokes, 1);
    assert.match(out.stdout, /Revoked sign-in/);
    await assert.rejects(stat(file), { code: "ENOENT" });
    for (const secret of [DEVICE_CODE, TOKENS.access_token, TOKENS.refresh_token]) {
      assert.equal((out.stdout + out.stderr).includes(secret), false);
    }
  } finally {
    server.close();
  }
});

test("a gateway that stays pending cannot loop forever or leave a credential", async () => {
  const { fetchImpl, posts } = gateway([]);
  const file = await tempPath();
  let clock = 0;
  await assert.rejects(login({
    gatewayUrl: "https://whale.example", deviceName: "fixture", credentialsPath: file,
    write: () => undefined, fetchImpl, now: () => clock,
    sleep: async ms => {
      clock += ms;
      assert.ok(clock <= STARTED.expires_in * 1000);
    },
  }), /expired/);
  assert.equal(clock, STARTED.expires_in * 1000);
  assert.equal(posts.filter(post => post.url.endsWith("/device_authorization")).length, 1);
  await assert.rejects(stat(file), { code: "ENOENT" });
});

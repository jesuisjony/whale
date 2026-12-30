import assert from "node:assert/strict";
import test from "node:test";
import { loadEnvConfig } from "../src/config.js";
import { hostedRead } from "../src/executor-server/hosted-reads.js";
import { registerHostedRoutes } from "../src/executor-server/hosted.js";
import { buildApp } from "../src/http.js";

const address = "0x" + "1".repeat(40);
const env = { DISABLED_CHAINS: "optimism, base, scroll" };
const zero = "0x" + "0".repeat(64);

test("disabled hosted chains return native and token balances without enabling transactions", async (t) => {
  const chains = { optimism: "0xa", base: "0x2105", scroll: "0x82750" };
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (!init?.body) return Response.json({});
    const { id, method } = JSON.parse(String(init.body));
    const chainId = Object.entries(chains).find(([key]) => String(url).includes(key))?.[1];
    const result = method === "eth_chainId" ? chainId : method === "eth_getBalance" ? "0x1" : zero;
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const accounts = Object.keys(chains).map(chainKey => ({ chainKey, address }));
  const result = await hostedRead({ kind: "portfolio", accounts }, env);
  assert.ok(result.kind === "portfolio" && result.status === "read");
  const config = loadEnvConfig(env);
  assert.equal(config.live, false);
  for (const chain of result.chains) {
    assert.equal(config.enabledChainKeys.has(chain.chainKey), false);
    assert.equal(chain.status, "read");
    assert.equal(chain.native?.raw, "1");
    assert.equal(chain.tokens[0].raw, "0");
  }
});

test("dashboard rejects a wrong network after rate limiting and logs only safe categories", async (t) => {
  const before = process.env;
  const rpc = "https://private.test/credential";
  process.env = { ...before, ...env, RPC_URL_8453: rpc };
  t.after(() => { process.env = before; });
  const token = "h".repeat(40);
  const app = await buildApp({ authTokens: ["executor-token-123456"], logger: false });
  t.after(() => app.close());
  registerHostedRoutes(app, { token });
  const warnings = t.mock.method(console, "warn", () => {});
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    const host = new URL(url).hostname;
    calls.push(host + " " + method);
    if (host === "private.test") return new Response(address + rpc, { status: 429 });
    const network = host === "mainnet.base.org" ? "0x1" : "0x2105";
    return Response.json({ jsonrpc: "2.0", id, result: method === "eth_chainId" ? network : method === "eth_getBalance" ? "0x0" : zero });
  });
  const uuid = "5d2a9c41-7b3e-4f60-8a1d-9e0c2b7f4a13";
  const response = await app.inject({ method: "POST", url: "/hosted/commands", headers: { authorization: `Bearer ${token}` },
    payload: { accountId: uuid, agentId: uuid, walletId: uuid, command: { kind: "balance", chainKey: "base", address } } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().holdings[0]?.raw, "0");
  assert.deepEqual(calls.slice(0, 3), ["private.test eth_chainId", "mainnet.base.org eth_chainId", "base-rpc.publicnode.com eth_chainId"]);
  const logs = JSON.stringify(warnings.mock.calls.map(call => call.arguments));
  assert.match(logs, /base.*429/);
  assert.doesNotMatch(logs, /private|credential|0x/);
});

test("malformed balances retry independently and a missing native balance preserves tokens", async (t) => {
  const retried: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (!init?.body) return Response.json({});
    const { id, method, params } = JSON.parse(String(init.body));
    const primary = new URL(url).hostname === "primary.test";
    const reply = (result: string) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "eth_chainId") return reply("0x2105");
    if (method === "eth_getBalance") return reply("invalid");
    const token = params[0].to.toLowerCase();
    if (!primary) retried.push(token);
    return reply(primary && token.startsWith("0x4200") ? "0x1" : zero);
  });
  const result = await hostedRead({ kind: "portfolio", accounts: [{ chainKey: "base", address }, { chainKey: "blast", address }] }, { RPC_URL_8453: "https://primary.test" });
  assert.ok(result.kind === "portfolio" && result.status === "read");
  const [base, blast] = result.chains;
  assert.equal(blast.status, "failed");
  assert.equal(base.status, "read");
  assert.equal(base.native, null);
  assert.deepEqual(base.tokens.map(token => token.raw), ["0", "0"]);
  assert.deepEqual(retried, ["0x4200000000000000000000000000000000000006"]);
  assert.ok(result.total.excluded.some(item => item.chainKey === "base" && item.reason === "read failed"));
});

test("a native timeout retries without replacing successful configured token reads", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (!init?.body) return Response.json({});
    const { id, method } = JSON.parse(String(init.body));
    const primary = new URL(url).hostname === "primary.test";
    if (primary && method === "eth_getBalance") throw new DOMException(address, "TimeoutError");
    const result = method === "eth_chainId" ? "0xa" : method === "eth_getBalance" ? "0x0" : primary ? zero : "0x";
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const result = await hostedRead({ kind: "portfolio", accounts: [{ chainKey: "optimism", address }, { chainKey: "solana", address: "1".repeat(32) }] }, { RPC_URL_10: "https://primary.test" });
  assert.ok(result.kind === "portfolio" && result.status === "read");
  const [chain, solana] = result.chains;
  assert.equal(chain.status, "read");
  assert.equal(chain.native?.raw, "0");
  assert.deepEqual(chain.tokens.map(token => token.raw), ["0", "0"]);
  assert.equal(solana.status, "failed");
  const logs = JSON.stringify(warnings.mock.calls.map(call => call.arguments));
  assert.match(logs, /optimism.*timeout/);
  assert.match(logs, /solana.*missing RPC/);
  assert.doesNotMatch(logs, /0x|primary/);
});

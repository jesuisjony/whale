import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { CommandDeps, WalletCommand } from "../src/commands.js";
import { hostedServiceToken, registerHostedRoutes } from "../src/executor-server/hosted.js";
import { hostedCommandSchema, walletCommandOf } from "../src/hosted-commands.js";
import { executorFrom } from "../src/gateway/config.js";
import { executorClient, ExecutorRefused } from "../src/gateway/executor-client.js";
import { buildApp } from "../src/http.js";
import { closeSpendPools } from "../src/spend.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const HOSTED_TOKEN = "h".repeat(40);
const IDS = { accountId: "5d2a9c41-7b3e-4f60-8a1d-9e0c2b7f4a13", walletId: "8f0c1a52-3f0e-4c7e-9a0b-0d9c1f6a2b31", agentId: "1b6e7d3c-9a2f-4e18-8c55-2f7a9d0e4c6b" };
const OTHER_ACCOUNT = "c7e1b0d4-2a6f-4c93-b58e-1f4d7a9c3e20";

test("the hosted wire shape refuses a mode, fractional or zero amounts, and unknown chains", () => {
  const quote = { kind: "quote", chainKey: "base", sellToken: USDC, buyToken: WETH, sellAmount: "1000000", slippageBps: 50, taker: null };
  assert.equal(hostedCommandSchema.safeParse(quote).success, true);
  for (const bad of [{ ...quote, mode: "live" }, { ...quote, sellAmount: "1.5" }, { ...quote, sellAmount: "0" }, { ...quote, sellAmount: "-1" }, { ...quote, chainKey: "dogechain" }, { ...quote, slippageBps: 5000 }]) {
    assert.equal(hostedCommandSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test("a hosted swap becomes a quote, a hosted transfer stays a dry-run, and a hosted bridge becomes a dry-run bridge plan", () => {
  const swap = walletCommandOf({ kind: "swap", chainKey: "base", sellToken: USDC, buyToken: WETH, sellAmount: "5", slippageBps: 50, taker: null, idempotencyKey: "swap-0001" });
  assert.equal(swap.kind, "quote");
  const transfer = walletCommandOf({ kind: "transfer", chainKey: "base", token: USDC, to: WETH, amount: "5", idempotencyKey: "xfer-0001" });
  assert.deepEqual(transfer.kind === "transfer" && transfer.mode, "dry_run");
  const bridge = { kind: "bridge" as const, fromChainKey: "base", toChainKey: "arbitrum", asset: "USDC" as const, to: WETH, amount: "10000000", sender: USDC, idempotencyKey: "bridge-0001" };
  assert.equal(hostedCommandSchema.safeParse(bridge).success, true);
  assert.equal(hostedCommandSchema.safeParse({ ...bridge, mode: "live" }).success, false);
  assert.equal(hostedCommandSchema.safeParse({ ...bridge, asset: "WETH" }).success, false);
  assert.deepEqual(walletCommandOf(bridge), { kind: "bridge", fromChainKey: "base", destination: { chainKey: "arbitrum", address: WETH }, asset: "USDC", amount: "10000000" });
});

test("the hosted service token must be long and must differ from the executor token", () => {
  assert.equal(hostedServiceToken({}, ["executor-token-123456"]), null);
  assert.throws(() => hostedServiceToken({ HOSTED_SERVICE_TOKEN: "short" }, []), /at least 32/);
  assert.throws(() => hostedServiceToken({ HOSTED_SERVICE_TOKEN: HOSTED_TOKEN }, [HOSTED_TOKEN]), /must differ/);
  assert.equal(hostedServiceToken({ HOSTED_SERVICE_TOKEN: HOSTED_TOKEN }, ["executor-token-123456"]), HOSTED_TOKEN);
  assert.equal(hostedServiceToken({ HOSTED_SERVICE_TOKEN: `${HOSTED_TOKEN}\n` }, ["executor-token-123456"]), HOSTED_TOKEN);
  assert.throws(() => hostedServiceToken({ HOSTED_SERVICE_TOKEN: ` ${HOSTED_TOKEN} ` }, [HOSTED_TOKEN]), /must differ/);
  assert.throws(() => hostedServiceToken({ HOSTED_SERVICE_TOKEN: " ".repeat(40) }, []), /at least 32/);
});

test("the executor's hosted route accepts only its own token and never reaches a sender", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const seen: WalletCommand[] = [];
  const depsFor = async (command: WalletCommand): Promise<CommandDeps> => {
    seen.push(command);
    return {
      quote: async (item) => ({ planId: "zeroex", kind: "aggregator", hops: [], priceImpactPct: 0.1, feeUsd: 0, buyAmount: "42", chain: item.sell.chain, chainKey: item.sell.chainKey }),
      execute: async () => {
        throw new Error("a hosted command reached execute");
      },
    };
  };
  const app = await buildApp({ authTokens: ["executor-token-123456"], logger: false });
  registerHostedRoutes(app, { token: HOSTED_TOKEN, depsFor, databaseUrl: process.env.TEST_DATABASE_URL ?? null });
  const issuedAt = new Date().toISOString();
  const agentId = randomUUID();
  try {
    const swap = { ...IDS, agentId, issuedAt, command: { kind: "swap", chainKey: "base", sellToken: USDC, buyToken: WETH, sellAmount: "1000000", slippageBps: 50, taker: null, idempotencyKey: "swap-0001" } };
    const post = (token: string, payload: unknown) => app.inject({ method: "POST", url: "/hosted/commands", headers: { authorization: `Bearer ${token}` }, payload: payload as Record<string, unknown> });
    assert.equal((await post("executor-token-123456", swap)).statusCode, 401);
    const liveOrder = { action: "order", mode: "live", symbol: "SOLUSDT", side: "SELL", type: "MARKET", quantity: "1" };
    assert.equal((await post(HOSTED_TOKEN, { ...IDS, agentId, command: { kind: "binance_perp", input: liveOrder } })).statusCode, 400);
    const planned = await post(HOSTED_TOKEN, swap);
    assert.equal(planned.statusCode, 200);
    assert.equal(planned.json().status, "would_swap");
    assert.equal(planned.json().quote.buyAmount, "42");
    const transfer = await post(HOSTED_TOKEN, { ...IDS, agentId, issuedAt, command: { kind: "transfer", chainKey: "base", token: USDC, to: WETH, amount: "5", idempotencyKey: "xfer-0001" } });
    assert.equal(transfer.json().status, "would_send");
    assert.equal((await post(HOSTED_TOKEN, { ...swap, command: { ...swap.command, mode: "live" } })).statusCode, 400);
    assert.deepEqual(seen.map((command) => command.kind), ["quote", "transfer"]);
  } finally {
    await app.close();
    await closeSpendPools();
  }
});

test("the hosted route reads a bearer token after one or more spaces", async () => {
  const depsFor = async (): Promise<CommandDeps> => ({
    quote: async (item) => ({ planId: "zeroex", kind: "aggregator", hops: [], priceImpactPct: 0.1, feeUsd: 0, buyAmount: "42", chain: item.sell.chain, chainKey: item.sell.chainKey }),
  });
  const app = await buildApp({ authTokens: ["executor-token-123456"], logger: false });
  registerHostedRoutes(app, { token: HOSTED_TOKEN, depsFor });
  try {
    const quote = { kind: "quote", chainKey: "base", sellToken: USDC, buyToken: WETH, sellAmount: "1000000", slippageBps: 50, taker: null };
    const post = (authorization: string) => app.inject({ method: "POST", url: "/hosted/commands", headers: { authorization }, payload: { ...IDS, command: quote } });
    assert.equal((await post(`Bearer ${HOSTED_TOKEN}`)).statusCode, 200);
    assert.equal((await post(`Bearer  ${HOSTED_TOKEN}`)).statusCode, 200);
    assert.equal((await post(`Bearer${HOSTED_TOKEN}`)).statusCode, 401);
  } finally {
    await app.close();
  }
});

test("the executor's hosted limit is per account and counts only requests that carry the service token", async () => {
  const depsFor = async (): Promise<CommandDeps> => ({
    quote: async (item) => ({ planId: "zeroex", kind: "aggregator", hops: [], priceImpactPct: 0.1, feeUsd: 0, buyAmount: "42", chain: item.sell.chain, chainKey: item.sell.chainKey }),
  });
  const app = await buildApp({ authTokens: ["executor-token-123456"], logger: false });
  registerHostedRoutes(app, { token: HOSTED_TOKEN, depsFor });
  try {
    const quote = { kind: "quote", chainKey: "base", sellToken: USDC, buyToken: WETH, sellAmount: "1000000", slippageBps: 50, taker: null };
    const post = (token: string, accountId: string) =>
      app.inject({ method: "POST", url: "/hosted/commands", headers: { authorization: `Bearer ${token}` }, payload: { ...IDS, accountId, command: quote } });
    for (let index = 0; index < 50; index += 1) assert.equal((await post("w".repeat(40), OTHER_ACCOUNT)).statusCode, 401);
    const first: number[] = [];
    for (let index = 0; index < 601; index += 1) first.push((await post(HOSTED_TOKEN, IDS.accountId)).statusCode);
    assert.deepEqual([...new Set(first.slice(0, 600))], [200]);
    assert.equal(first[600], 429);
    const other: number[] = [];
    for (let index = 0; index < 600; index += 1) other.push((await post(HOSTED_TOKEN, OTHER_ACCOUNT)).statusCode);
    assert.deepEqual([...new Set(other)], [200]);
  } finally {
    await app.close();
  }
});

test("the gateway reaches the hosted route under any path on HOSTED_EXECUTOR_URL", async () => {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => (urls.push(String(input)), new Response("{}"))) as typeof fetch;
  const request = { ...IDS, command: { kind: "balance" as const, chainKey: "base", address: WETH } };
  for (const base of ["http://executor.internal:8080", "http://executor.internal:8080/whale", "http://executor.internal:8080/whale/"]) {
    await executorClient({ url: new URL(base), token: HOSTED_TOKEN }, fetchImpl).run(request);
  }
  assert.deepEqual(urls, ["http://executor.internal:8080/hosted/commands", "http://executor.internal:8080/whale/hosted/commands", "http://executor.internal:8080/whale/hosted/commands"]);
});

test("the gateway treats only the executor's own 400, 401, 403, and 429 as definite refusals, and any other failure as an unknown outcome", async () => {
  const request = { ...IDS, command: { kind: "balance" as const, chainKey: "base", address: WETH } };
  const answering = (status: number) => executorClient({ url: new URL("http://executor.internal:8080"), token: HOSTED_TOKEN }, (async () => new Response("{}", { status })) as typeof fetch);
  for (const status of [400, 401, 403, 429]) await assert.rejects(answering(status).run(request), (error: unknown) => error instanceof ExecutorRefused, String(status));
  for (const status of [404, 408, 421, 499, 500, 502, 503]) await assert.rejects(answering(status).run(request), (error: unknown) => error instanceof Error && !(error instanceof ExecutorRefused), String(status));
});

test("an executor without a database refuses hosted sends and does not claim any send never started", async () => {
  const app = await buildApp({ authTokens: ["executor-token-123456"], logger: false });
  registerHostedRoutes(app, { token: HOSTED_TOKEN });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const reply = await app.inject({ method: "POST", url: new URL(String(input)).pathname, headers: init?.headers as Record<string, string>, payload: String(init?.body) });
    return new Response(reply.body, { status: reply.statusCode });
  }) as typeof fetch;
  const client = (token: string) => executorClient({ url: new URL("http://executor.internal:8080"), token }, fetchImpl);
  try {
    const send = { ...IDS, issuedAt: new Date().toISOString(), command: { kind: "transfer" as const, chainKey: "base", token: USDC, to: WETH, amount: "5", idempotencyKey: "xfer-0001" } };
    await assert.rejects(client(HOSTED_TOKEN).run(send), /executor answered 403/);
    const lookup = { ...IDS, idempotencyKey: "swap-0001", issuedBefore: new Date().toISOString() };
    await assert.rejects(client(HOSTED_TOKEN).report(lookup), (error: unknown) => error instanceof Error && !(error instanceof ExecutorRefused) && /503/.test(error.message));
    await assert.rejects(client("executor-token-123456").report(lookup), ExecutorRefused);
    await assert.rejects(client(HOSTED_TOKEN).report({ ...lookup, idempotencyKey: "bad key!" }), ExecutorRefused);
  } finally {
    await app.close();
  }
});

test("HOSTED_EXECUTOR_URL with a query or fragment is refused at config load", () => {
  const env = { HOSTED_SERVICE_TOKEN: HOSTED_TOKEN };
  assert.equal(executorFrom({ ...env, HOSTED_EXECUTOR_URL: "http://executor.internal:8080/whale" })?.url.pathname, "/whale");
  for (const url of ["http://executor.internal:8080/whale?region=1", "http://executor.internal:8080/whale#top", "http://executor.internal:8080/whale?"]) {
    assert.throws(() => executorFrom({ ...env, HOSTED_EXECUTOR_URL: url }), /HOSTED_EXECUTOR_URL must not carry a query or fragment/, url);
  }
});

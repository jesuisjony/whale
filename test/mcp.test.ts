import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { agentTypedData, type HyperliquidAction } from "../src/hyperliquid.js";
import { localSender } from "../src/local-sends.js";
import { createHandler, type McpDeps } from "../src/mcp-server.js";
import { startSignerQueue } from "../src/signer-queue.js";

function deps(): McpDeps {
  return {
    executorUrl: "http://executor",
    executorAuthToken: "executor-token",
    fetchImpl: async (url) => new Response(JSON.stringify({ url: String(url), live: false }), { status: 200 }),
  };
}

test("tools/list names the wallet commands", async () => {
  const handle = createHandler(deps());
  const reply = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as { result: { tools: { name: string }[] } };
  assert.deepEqual(reply.result.tools.map((tool) => tool.name), ["wallet_status", "quote", "swap", "bridge", "balance", "perp", "perp_cancel", "perp_positions", "binance_perp", "transfer", "bitcoin_wallet", "portfolio", "find_token", "send_bitcoin", "caps", "ready", "verify_tx"]);
});

test("send_bitcoin goes to whale-signer in both modes, and without it skips with the setup it needs", async () => {
  const seen: unknown[] = [];
  const call = async (localSend: McpDeps["localSend"], args: Record<string, unknown>) => {
    const handle = createHandler({ ...deps(), ...(localSend ? { localSend } : {}) });
    const reply = (await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "send_bitcoin", arguments: args } })) as { result: { isError?: boolean; content: { text: string }[] } };
    return reply.result;
  };
  const args = { idempotencyKey: "k", to: "bcrt1qowner", sats: "6000" };
  const skipped = JSON.parse((await call(undefined, { ...args, mode: "live" })).content[0]?.text ?? "") as { status: string; reason: string };
  assert.equal(skipped.status, "skipped");
  assert.match(skipped.reason, /needs whale-signer/);
  const fake: McpDeps["localSend"] = async (command) => {
    seen.push(command);
    return { kind: "send_bitcoin", status: "planned", reason: "dry-run: nothing was signed", jobs: [] };
  };
  await call(fake, args);
  await call(fake, { ...args, mode: "live" });
  assert.deepEqual(seen, [{ kind: "send_bitcoin", ...args, mode: "dry_run" }, { kind: "send_bitcoin", ...args, mode: "live" }]);
  assert.equal((await call(fake, { ...args, sats: 6000 })).isError, true, "sats must be a string of satoshis");
});

test("initialize names the whale server", async () => {
  const handle = createHandler(deps());
  const reply = (await handle({ jsonrpc: "2.0", id: 1, method: "initialize" })) as { result: { serverInfo: { name: string } } };
  assert.equal(reply.result.serverInfo.name, "whale");
});

test("wallet_status reads the executor and a quote with no provider skips", async () => {
  const handle = createHandler(deps());
  const status = (await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "wallet_status", arguments: {} } })) as { result: { content: { text: string }[] } };
  assert.match(status.result.content[0].text, /executor/);
  const quote = (await handle({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "quote",
      arguments: {
        sell: { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: "0x1", symbol: "USDC", decimals: 6 },
        buy: { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: "0x2", symbol: "WETH", decimals: 18 },
        sellAmount: "1",
        taker: null,
        slippageBps: 50,
      },
    },
  })) as { result: { content: { text: string }[] } };
  const value = JSON.parse(quote.result.content[0].text) as { status: string };
  assert.equal(value.status, "skipped");
});

const SERVER = fileURLToPath(new URL("../src/mcp-server.js", import.meta.url));

function runServer(input: string, extra: Record<string, string> = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WHALE_GATEWAY_URL|WHALE_API_KEY|WHALE_CREDENTIALS|XDG_CONFIG_HOME|WHALE_SIGNER_.*|SUPPORT_TIERS)$/.test(key)));
  return spawnSync(process.execPath, [SERVER], { input, env: { ...env, ...extra }, encoding: "utf8", timeout: 10_000 });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("the stdio server refuses an API key without a gateway URL", () => {
  const result = runServer("", { WHALE_API_KEY: "whale_key" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /WHALE_API_KEY needs WHALE_GATEWAY_URL/);
});

test("swapped gateway settings exit with a fixed message that never prints the key", () => {
  const secret = "whale_000000000000_SECRETSECRETSECRETSECRETSECRETSECRETSECRETSEC";
  for (const extra of <Record<string, string>[]>[{ WHALE_GATEWAY_URL: secret, WHALE_API_KEY: "https://whale.example" }, { WHALE_GATEWAY_URL: "http://whale.example", WHALE_API_KEY: secret }]) {
    const result = runServer("", extra);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^whale: WHALE_GATEWAY_URL /);
    assert.equal(result.stderr.includes("SECRET"), false, result.stderr);
    assert.equal(result.stderr.split("\n").filter(Boolean).length, 1, result.stderr);
  }
});

test("an API key that is not a valid header value exits with a fixed message that never prints it", () => {
  for (const key of ["whale_000000000000_SECRET\nx", "whale_000000000000_SECRET\rx", "whale_000000000000 SECRET"]) {
    const result = runServer("", { WHALE_GATEWAY_URL: "https://whale.example", WHALE_API_KEY: key });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "whale: WHALE_API_KEY must be one line of printable characters with no spaces\n");
    assert.equal(result.stdout, "");
  }
});

test("a malformed stdin line gets a JSON-RPC error and the server keeps serving", () => {
  const result = runServer(`not json\nnull\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
  assert.equal(result.status, 0);
  assert.deepEqual(result.stdout.trim().split("\n").map((line) => JSON.parse(line) as unknown), [
    { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } },
    { jsonrpc: "2.0", id: 2, result: {} },
  ]);
});

test("perp tool text matches its flat vs open-position leverage rules and HYPERCORE_SELL_LIMITS behavior", async () => {
  const listed = (await createHandler(deps())({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as { result: { tools: { name: string; description: string }[] } };
  const perpTool = listed.result.tools.find((tool) => tool.name === "perp");
  assert.ok(perpTool);
  assert.match(perpTool.description, /notionalUsd \(in USD, not smallest units\)/);
  assert.match(perpTool.description, /whale-signer's key signs for/);
  assert.match(perpTool.description, /hyperliquid agent is not approved/);
  assert.match(perpTool.description, /With no position it sets 1x isolated leverage/);
  assert.match(perpTool.description, /With a position open, the order runs at that position's margin mode and leverage, cross included/);
  assert.match(perpTool.description, /hypercore:perp:<asset>:sold/);
  assert.match(perpTool.description, /not reduce-only, so a sell larger than the long closes it and opens a short/);
  assert.match(perpTool.description, /With reduceOnly true, Whale reads the open position on the opposing side/);
  assert.match(perpTool.description, /mode paper needs no whale-signer/);
  assert.doesNotMatch(perpTool.description, /side sell reduces a long/);
  assert.doesNotMatch(perpTool.description, /refuses every order until MAX_USD_PER_TRADE/);
  assert.doesNotMatch(perpTool.description, /A live sell is refused unless HYPERCORE_SELL_LIMITS/);
  assert.match(perpTool.description, /refuses a notionalUsd under 10 before it signs, in dry_run and paper too, and refuses every perp order while MAX_USD_PER_TRADE is under 10/);
  assert.match(perpTool.description, /caps \(MAX_USD_PER_TRADE, DAILY_USD_CAP, MAX_PERP_LEVERAGE, and HYPERCORE_SELL_LIMITS\) are optional and unlimited when unset/);
  assert.match(perpTool.description, /refuses an order whose size, rounded down to the coin's lot size, is worth under 10 USD at the mark or at its slippage-capped limit/);
  assert.match(perpTool.description, /As guidance, not a guarantee, use a notionalUsd of 11 or more under a MAX_USD_PER_TRADE of 11 or more/);

  let positions: unknown[] = [];
  const info = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const { type } = JSON.parse(body) as { type: string };
      const reply = type === "meta" ? { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }, { name: "ETH", szDecimals: 4, maxLeverage: 25 }] } : type === "allMids" ? { BTC: "91000", ETH: "1750" } : type === "clearinghouseState" ? { assetPositions: positions } : null;
      res.writeHead(reply ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => info.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(info.address() as AddressInfo).port}`;
  const token = "t".repeat(40);
  const key = `0x${"11".repeat(32)}` as Hex;
  const account = privateKeyToAccount(key);
  const setup = { evmAddress: account.address, solanaAddress: Keypair.fromSeed(new Uint8Array(32).fill(3)).publicKey.toBase58(), token, port: 0, answerTimeoutMs: 5_000, bitcoinPublicKey: null };
  const queue = await startSignerQueue({ token, port: 0, answerTimeoutMs: 5_000 });
  const callPerp = async (env: Record<string, string>, args: Record<string, unknown>) => {
    const handle = createHandler({ ...deps(), localSend: localSender({ HYPERLIQUID_API_URL: url, MAX_USD_PER_TRADE: "12", DAILY_USD_CAP: "50", MAX_PERP_LEVERAGE: "3", ...env }, queue, setup) });
    const reply = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "perp", arguments: args } })) as { result: { content: { text: string }[] } };
    return JSON.parse(reply.result.content[0]!.text) as { status: string; reason: string; broadcast: boolean };
  };
  try {
    const flatDrySell = await callPerp({}, { idempotencyKey: "flat-sell", coin: "ETH", side: "sell", notionalUsd: 12, slippageBps: 50, mode: "dry_run" });
    assert.equal(flatDrySell.status, "would_send");
    assert.match(flatDrySell.reason, /leverage 1 isolated .* actions updateLeverage,order$/);

    positions = [{ position: { coin: "ETH", szi: "0.01", leverage: { type: "cross", value: 10 } } }];
    for (const side of ["buy", "sell"] as const) {
      const openDry = await callPerp({}, { idempotencyKey: `open-${side}`, coin: "ETH", side, notionalUsd: 12, slippageBps: 50, mode: "dry_run" });
      assert.equal(openDry.status, "would_send");
      assert.match(openDry.reason, /open position leverage .* actions order$/);
    }

    const overLimit = await callPerp({ HYPERCORE_SELL_LIMITS: JSON.stringify({ "hypercore:perp:1:sold": "1" }) }, { idempotencyKey: "live-over-limit", coin: "ETH", side: "sell", notionalUsd: 12, slippageBps: 50, mode: "live" });
    assert.equal(overLimit.status, "skipped");
    assert.match(overLimit.reason, /^hypercore: \d+ of hypercore:perp:1:sold is above its 1 limit$/);

    const signedPromise = callPerp({ HYPERCORE_SELL_LIMITS: JSON.stringify({ "hypercore:perp:1:sold": "1000000" }) }, { idempotencyKey: "live-with-limit", coin: "ETH", side: "sell", notionalUsd: 12, slippageBps: 50, mode: "live" });
    const leased = await fetch(`${queue.url}/signer/v1/jobs?wait=5`, { headers: { authorization: `Bearer ${token}` } });
    const job = (await leased.json()) as { id: string; payload: { network: string; nonce: number; action: HyperliquidAction } };
    assert.equal(job.payload.action.type, "order");
    const raw = await account.signTypedData(agentTypedData(job.payload.action, job.payload.nonce, job.payload.network === "mainnet"));
    const signature = { r: `0x${raw.slice(2, 66)}`, s: `0x${raw.slice(66, 130)}`, v: Number.parseInt(raw.slice(130, 132), 16) };
    await fetch(`${queue.url}/signer/v1/jobs/${job.id}/result`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ decision: "signed", result: { signature } }) });
    const signed = await signedPromise;
    assert.equal(signed.status, "signed");
    assert.equal(signed.broadcast, false);
  } finally {
    await queue.close();
    await new Promise<void>((resolve) => info.close(() => resolve()));
  }
});

test("with whale-signer configured, an unusable config exits 1 with one redacted line", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-mcp-"));
  try {
    const keystore = path.join(dir, "keystore.json");
    writeFileSync(keystore, JSON.stringify({ evmAddress: "0x000000000000000000000000000000000000dEaD", solanaAddress: "11111111111111111111111111111111" }));
    writeFileSync(path.join(dir, "keystore.token"), "t".repeat(40));
    const typo = runServer("", { WHALE_SIGNER_KEYSTORE: keystore, WHALE_SIGNER_PORT: String(await freePort()), SUPPORT_TIERS: "bitcon:dry_run" });
    assert.equal(typo.status, 1);
    assert.equal(typo.stdout, "");
    assert.match(typo.stderr, /^whale: config is not usable: SUPPORT_TIERS names unknown chain bitcon\. Known: /);
    assert.equal(typo.stderr.split("\n").filter(Boolean).length, 1, typo.stderr);
    const leaked = runServer("", { WHALE_SIGNER_KEYSTORE: keystore, WHALE_SIGNER_PORT: String(await freePort()), SUPPORT_TIERS: `0x${"ab".repeat(32)}:live` });
    assert.equal(leaked.status, 1);
    assert.equal(leaked.stderr.includes("ab".repeat(16)), false, leaked.stderr);
    assert.match(leaked.stderr, /^whale: config is not usable: SUPPORT_TIERS names unknown chain \[redacted\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool discovery survives a rejected request and a fresh connection", async () => {
  const connect = async () => {
    const handle = createHandler(deps());
    const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize" }) as { result: { capabilities: { tools: unknown } } };
    assert.ok(init.result.capabilities.tools);
    return handle;
  };
  const list = async (handle: ReturnType<typeof createHandler>) => {
    const reply = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" }) as {
      result: { tools: { name: string; inputSchema: { type: string; properties?: object; required?: string[] } }[] };
    };
    const names = reply.result.tools.map(tool => tool.name).sort();
    assert.ok(names.includes("quote") && names.includes("balance"));
    assert.equal(new Set(names).size, names.length);
    for (const { inputSchema } of reply.result.tools) {
      assert.equal(inputSchema.type, "object");
      for (const field of inputSchema.required ?? []) assert.ok(Object.hasOwn(inputSchema.properties ?? {}, field));
    }
    return names;
  };
  const first = await connect();
  const before = await list(first);
  const rejected = await first({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "missing_tool", arguments: {} } }) as { result: { isError: boolean } };
  assert.equal(rejected.result.isError, true);
  assert.deepEqual(await list(first), before);
  assert.deepEqual(await list(await connect()), before);
});

test("local status needs no executor and exposes only configuration summaries", async () => {
  const handle = createHandler({
    executorUrl: "http://127.0.0.1:8788",
    executorAuthToken: null,
    env: { MAX_USD_PER_TRADE: "12", DAILY_USD_CAP: "90", DISABLED_CHAINS: "base", JUPITER_API_KEY: "fixture" },
    fetchImpl: async () => { throw new Error("unexpected network request"); },
  });
  const reply = await handle({ id: 1, method: "tools/call", params: { name: "wallet_status" } }) as { result: { content: { text: string }[] } };
  const text = reply.result.content[0].text;
  const status = JSON.parse(text);
  assert.equal(status.source, "local");
  assert.equal(status.broadcastConfigured, false);
  assert.equal(status.signerConnected, false);
  assert.equal(status.maxUsdPerTrade, 12);
  assert.equal(status.dailyUsdCap, 90);
  assert.ok(status.enabledChains.length && !status.enabledChains.includes("base"));
  assert.doesNotMatch(text, /fixture/);
});

test("credentialed loopback status still consults the executor", async () => {
  const handle = createHandler({ ...deps(), executorUrl: "http://127.0.0.1:8788" });
  const reply = await handle({ id: 1, method: "tools/call", params: { name: "wallet_status" } }) as { result: { content: { text: string }[] } };
  assert.equal(JSON.parse(reply.result.content[0].text).url, "http://127.0.0.1:8788/status");
});

test("local status needs a recent authenticated signer poll", async (t) => {
  let poll: number | null = null;
  const token = "x".repeat(32);
  const queue = await startSignerQueue({ token, port: 0, answerTimeoutMs: 1000, onPoll: () => { poll = Date.now(); } });
  t.after(() => queue.close());
  const handle = createHandler({
    executorUrl: "http://127.0.0.1:8788", executorAuthToken: null, env: {},
    localSend: async () => { throw new Error("unexpected send"); }, lastSignerPoll: () => poll,
  });
  const status = async () => {
    const reply = await handle({ id: 1, method: "tools/call", params: { name: "wallet_status" } }) as { result: { content: { text: string }[] } };
    return JSON.parse(reply.result.content[0].text);
  };
  const jobs = queue.url + "/signer/v1/jobs";
  assert.equal((await status()).signerQueueOpen, true);
  assert.equal((await fetch(jobs)).status, 401);
  assert.equal((await status()).signerConnected, false);
  assert.equal((await fetch(jobs, { headers: { authorization: "Bearer " + token } })).status, 204);
  assert.equal((await status()).signerConnected, true);
  poll = Date.now() - 61000;
  assert.equal((await status()).signerConnected, false);
});

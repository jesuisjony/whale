import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { decodeFunctionData, erc20Abi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { runCaps } from "../src/caps-command.js";
import { localSender } from "../src/local-sends.js";
import { createHandler } from "../src/mcp-server.js";
import type { ReadinessReaders } from "../src/readiness-facts.js";
import { runReadiness } from "../src/readiness-fix.js";
import { parseReadiness, type Readiness } from "../src/readiness.js";
import { startSignerQueue, type SignerQueue } from "../src/signer-queue.js";
import { whaleSignerSetup } from "../src/whale-signer.js";

const SOLANA = "11111111111111111111111111111111";
const OWNER = `0x${"22".repeat(20)}`;
const STRANGER = `0x${"33".repeat(20)}`;
const ROUTER = `0x${"44".repeat(20)}`;
const OTHER_ROUTER = `0x${"55".repeat(20)}`;
const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const USDC = { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 };
const WETH = { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 };
const TOKEN = `token-SECRET-${"t".repeat(40)}`;
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;

type RpcStub = { url: string; methods: string[]; broadcastAttempts: number };

async function startRpcStub(t: TestContext, options: { allowance?: bigint; balance?: bigint; native?: bigint; nonce?: number } = {}): Promise<RpcStub> {
  const methods: string[] = [];
  let broadcastAttempts = 0;
  const server = createHttpServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      const parsed = JSON.parse(raw) as { id: number; method: string; params?: unknown[] } | Array<{ id: number; method: string; params?: unknown[] }>;
      const handleOne = (body: { id: number; method: string; params?: unknown[] }) => {
        methods.push(body.method);
        if (body.method === "eth_sendRawTransaction") {
          broadcastAttempts += 1;
          return { jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "broadcast is forbidden in tests" } };
        }
        if (body.method === "eth_chainId") return { jsonrpc: "2.0", id: body.id, result: "0x2105" };
        if (body.method === "eth_getBlockByNumber") {
          return { jsonrpc: "2.0", id: body.id, result: { number: "0x1", baseFeePerGas: "0xf4240", gasLimit: "0x1c9c380", timestamp: "0x65000000", transactions: [] } };
        }
        if (body.method === "eth_maxPriorityFeePerGas") return { jsonrpc: "2.0", id: body.id, result: "0x186a0" };
        if (body.method === "eth_gasPrice") return { jsonrpc: "2.0", id: body.id, result: "0xf4240" };
        if (body.method === "eth_estimateGas") return { jsonrpc: "2.0", id: body.id, result: "0x11170" };
        if (body.method === "eth_getTransactionCount") return { jsonrpc: "2.0", id: body.id, result: `0x${(options.nonce ?? 5).toString(16)}` };
        if (body.method === "eth_getBalance") return { jsonrpc: "2.0", id: body.id, result: `0x${(options.native ?? 10n ** 18n).toString(16)}` };
        if (body.method === "eth_simulateV1") return { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } };
        if (body.method === "eth_call") {
          const call = body.params?.[0] as { data?: string } | undefined;
          const selector = (call?.data ?? "").slice(0, 10);
          if (selector === "0x313ce567") return { jsonrpc: "2.0", id: body.id, result: word(6n) };
          if (selector === "0x70a08231") return { jsonrpc: "2.0", id: body.id, result: word(options.balance ?? 10_000_000n) };
          if (selector === "0xdd62ed3e") return { jsonrpc: "2.0", id: body.id, result: word(options.allowance ?? 0n) };
          if (selector === "0x095ea7b3") return { jsonrpc: "2.0", id: body.id, result: word(1n) };
          return { jsonrpc: "2.0", id: body.id, result: "0x" };
        }
        return { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: `unsupported ${body.method}` } };
      };
      const out = Array.isArray(parsed) ? parsed.map(handleOne) : handleOne(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    methods,
    get broadcastAttempts() {
      return broadcastAttempts;
    },
  };
}

async function startPriceStub(t: TestContext): Promise<string> {
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const addr = url.searchParams.get("contract_addresses");
    res.writeHead(200, { "content-type": "application/json" });
    if (addr) res.end(JSON.stringify({ [addr]: { usd: 1 } }));
    else res.end(JSON.stringify({ ethereum: { usd: 3000 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type WalletFixture = { dir: string; keystore: string; capsFile: string; key: Hex; evmAddress: string; env: NodeJS.ProcessEnv };

function createWallet(t: TestContext, extra: NodeJS.ProcessEnv = {}): WalletFixture {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-ready-fix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const keystore = path.join(dir, "signer.json");
  const capsFile = path.join(dir, "caps.json");
  writeFileSync(keystore, JSON.stringify({ evmAddress: account.address, solanaAddress: SOLANA }));
  writeFileSync(path.join(dir, "signer.token"), TOKEN);
  const env: NodeJS.ProcessEnv = {
    WHALE_SIGNER_KEYSTORE: keystore,
    WHALE_CAPS_FILE: capsFile,
    OWNER_WITHDRAW_ADDRESSES: OWNER,
    ROUTER_ALLOWLIST_JSON: JSON.stringify({ 8453: [ROUTER] }),
    ...extra,
  };
  return { dir, keystore, capsFile, key, evmAddress: account.address, env };
}

type SignerJob = { id: string; kind: "evm" | "solana"; payload: Record<string, unknown> };

async function runSignerWorker(
  queue: SignerQueue,
  key: Hex,
  mode: "sign" | "refuse" = "sign",
): Promise<{ jobs: SignerJob[]; stop: () => void }> {
  const jobs: SignerJob[] = [];
  let running = true;
  const account = privateKeyToAccount(key);
  const loop = (async () => {
    while (running) {
      const response = await fetch(`${queue.url}/signer/v1/jobs?wait=1`, { headers: { authorization: `Bearer ${TOKEN}` } }).catch(() => null);
      if (!response || response.status !== 200) continue;
      const job = (await response.json()) as SignerJob;
      jobs.push(job);
      if (mode === "refuse") {
        await fetch(`${queue.url}/signer/v1/jobs/${job.id}/result`, {
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ decision: "refused", reasons: ["policy refused approval in whale-signer"] }),
        });
        continue;
      }
      const tx = job.payload.tx as Record<string, string>;
      const signed = await account.signTransaction({
        type: "eip1559",
        chainId: job.payload.chainId as number,
        nonce: Number(tx.nonce),
        to: tx.to as Hex,
        value: BigInt(tx.value),
        data: tx.data as Hex,
        gas: BigInt(tx.gas),
        maxFeePerGas: BigInt(tx.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
      });
      await fetch(`${queue.url}/signer/v1/jobs/${job.id}/result`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ decision: "signed", result: { signedTransaction: signed } }),
      });
    }
  })();
  return {
    jobs,
    stop: () => {
      running = false;
      void loop;
    },
  };
}

function fakeReaders(overrides: { balance?: bigint; native?: bigint; allowance?: bigint; price?: number | null } = {}): ReadinessReaders {
  return {
    balance: async (_chainKey, token) => (token.toLowerCase() === NATIVE ? (overrides.native ?? 10n ** 18n) : (overrides.balance ?? 10_000_000n)),
    allowance: async () => overrides.allowance ?? 0n,
    decimals: async () => 6,
    prices: async () => () => (overrides.price === undefined ? 1 : overrides.price),
  };
}

test("missing allowance signs one exact-amount approval through withPolicy and whale-signer with WHALE_BROADCAST off and re-checks ready", async (t) => {
  const rpc = await startRpcStub(t, { allowance: 0n });
  const prices = await startPriceStub(t);
  const wallet = createWallet(t, { RPC_URL_8453: rpc.url, COINGECKO_API_BASE: prices, ALLOW_HOT_APPROVAL: "true" });
  runCaps(wallet.env, { action: "set", chain: "base", values: { perTx: 100 } });
  const capsBefore = readFileSync(wallet.capsFile, "utf8");
  const routerAllowlistBefore = wallet.env.ROUTER_ALLOWLIST_JSON;
  const withdrawAllowlistBefore = wallet.env.OWNER_WITHDRAW_ADDRESSES;

  const queue = await startSignerQueue({ token: TOKEN, port: 0, answerTimeoutMs: 5_000 });
  t.after(() => queue.close());
  const worker = await runSignerWorker(queue, wallet.key, "sign");
  t.after(() => worker.stop());

  const setup = whaleSignerSetup(wallet.env);
  assert.ok(setup);
  const send = localSender(wallet.env, queue, setup);
  const request = parseReadiness({ operation: "swap", chainKey: "base", asset: USDC, amount: "5000000", router: ROUTER, fix: true });

  const result = await runReadiness(wallet.env, request, { localSend: send });
  assert.equal(result.ready, true);
  assert.deepEqual(result.blockers.map((b) => b.type), ["broadcast_off"]);
  assert.equal(result.fixes?.length, 1);
  const fix = result.fixes?.[0];
  assert.ok(fix && fix.blocker === "allowance_missing" && fix.status === "signed");
  assert.equal(fix.broadcast, false);
  assert.equal(fix.spender.toLowerCase(), ROUTER.toLowerCase());
  assert.equal(fix.amount, "5000000");
  assert.equal(fix.nonce, 5);
  assert.match(fix.txHash, /^0x[0-9a-f]{64}$/);

  assert.equal(worker.jobs.length, 1);
  const tx = worker.jobs[0]?.payload.tx as { to: string; data: Hex; value: string };
  assert.equal(tx.to.toLowerCase(), USDC.address.toLowerCase());
  assert.equal(tx.value, "0");
  const decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data });
  assert.equal(decoded.functionName, "approve");
  assert.equal(String(decoded.args[0]).toLowerCase(), ROUTER.toLowerCase());
  assert.equal(decoded.args[1], 5_000_000n);

  assert.equal(rpc.broadcastAttempts, 0);
  assert.equal(readFileSync(wallet.capsFile, "utf8"), capsBefore);
  assert.equal(wallet.env.ROUTER_ALLOWLIST_JSON, routerAllowlistBefore);
  assert.equal(wallet.env.OWNER_WITHDRAW_ADDRESSES, withdrawAllowlistBefore);
});

test("approval is refused when router is not in ROUTER_ALLOWLIST_JSON and sends zero jobs to whale-signer", async (t) => {
  const rpc = await startRpcStub(t, { allowance: 0n });
  const prices = await startPriceStub(t);
  const wallet = createWallet(t, { RPC_URL_8453: rpc.url, COINGECKO_API_BASE: prices, ALLOW_HOT_APPROVAL: "true" });

  const queue = await startSignerQueue({ token: TOKEN, port: 0, answerTimeoutMs: 5_000 });
  t.after(() => queue.close());
  const worker = await runSignerWorker(queue, wallet.key, "sign");
  t.after(() => worker.stop());

  const setup = whaleSignerSetup(wallet.env);
  assert.ok(setup);
  const send = localSender(wallet.env, queue, setup);
  const request = parseReadiness({ operation: "swap", chainKey: "base", asset: USDC, amount: "5000000", router: OTHER_ROUTER, fix: true });

  const result = await runReadiness(wallet.env, request, { localSend: send });
  assert.equal(result.ready, false);
  assert.ok(result.blockers.some((b) => b.type === "allowance_missing"));
  assert.equal(result.fixes?.length, 1);
  const fix = result.fixes?.[0];
  assert.ok(fix && fix.blocker === "allowance_missing" && fix.status === "refused");
  assert.match(fix.reason, /allowlisted router/);
  assert.equal(worker.jobs.length, 0);
  assert.equal(rpc.broadcastAttempts, 0);
  assert.equal(existsSync(wallet.capsFile), false);
});

test("approval is refused when ALLOW_HOT_APPROVAL is unset and when whale-signer refuses the job", async (t) => {
  const rpc = await startRpcStub(t, { allowance: 0n });
  const prices = await startPriceStub(t);

  const hotOff = createWallet(t, { RPC_URL_8453: rpc.url, COINGECKO_API_BASE: prices });
  const queue1 = await startSignerQueue({ token: TOKEN, port: 0, answerTimeoutMs: 5_000 });
  t.after(() => queue1.close());
  const worker1 = await runSignerWorker(queue1, hotOff.key, "sign");
  t.after(() => worker1.stop());
  const setup1 = whaleSignerSetup(hotOff.env);
  assert.ok(setup1);
  const request = parseReadiness({ operation: "swap", chainKey: "base", asset: USDC, amount: "5000000", router: ROUTER, fix: true });

  const refusedLocal = await runReadiness(hotOff.env, request, { localSend: localSender(hotOff.env, queue1, setup1) });
  assert.equal(refusedLocal.ready, false);
  assert.ok(refusedLocal.blockers.some((b) => b.type === "allowance_missing"));
  const fix1 = refusedLocal.fixes?.[0];
  assert.ok(fix1 && fix1.blocker === "allowance_missing" && fix1.status === "refused");
  assert.equal(worker1.jobs.length, 0);

  const signerRefuses = createWallet(t, { RPC_URL_8453: rpc.url, COINGECKO_API_BASE: prices, ALLOW_HOT_APPROVAL: "true" });
  const queue2 = await startSignerQueue({ token: TOKEN, port: 0, answerTimeoutMs: 5_000 });
  t.after(() => queue2.close());
  const worker2 = await runSignerWorker(queue2, signerRefuses.key, "refuse");
  t.after(() => worker2.stop());
  const setup2 = whaleSignerSetup(signerRefuses.env);
  assert.ok(setup2);

  const refusedSigner = await runReadiness(signerRefuses.env, request, { localSend: localSender(signerRefuses.env, queue2, setup2) });
  assert.equal(refusedSigner.ready, false);
  assert.ok(refusedSigner.blockers.some((b) => b.type === "allowance_missing"));
  const fix2 = refusedSigner.fixes?.[0];
  assert.ok(fix2 && fix2.blocker === "allowance_missing" && fix2.status === "refused");
  assert.match(fix2.reason, /policy refused approval in whale-signer/);
  assert.equal(worker2.jobs.length, 1);
  assert.equal(rpc.broadcastAttempts, 0);
});

test("stale_quote is detected when quotedAtMs is stale and fix refreshes it to ready", async (t) => {
  const wallet = createWallet(t, { RPC_URL_8453: "http://rpc.invalid", QUOTE_TTL_MS: "2000" });
  const staleAt = Date.now() - 60_000;
  const baseRequest = { operation: "swap", chainKey: "base", asset: USDC, amount: "5000000", buyAsset: WETH, quotedAtMs: staleAt };

  const withoutFix = await runReadiness(wallet.env, parseReadiness(baseRequest), { readers: fakeReaders({ allowance: 10_000_000n }) });
  assert.equal(withoutFix.ready, false);
  assert.ok(withoutFix.blockers.some((b) => b.type === "stale_quote"));
  assert.equal(withoutFix.fixes, undefined);

  const refreshedAt = Date.now();
  const withFix = await runReadiness(wallet.env, parseReadiness({ ...baseRequest, fix: true }), {
    readers: fakeReaders({ allowance: 10_000_000n }),
    refreshQuote: async () => ({ quotedAtMs: refreshedAt, provider: "zeroex", buyAmount: "1500000000000000" }),
  });
  assert.equal(withFix.ready, true);
  assert.deepEqual(withFix.blockers.map((b) => b.type), ["broadcast_off"]);
  assert.deepEqual(withFix.fixes, [
    { blocker: "stale_quote", status: "fixed", operation: "swap", chainKey: "base", quotedAtMs: refreshedAt, provider: "zeroex", buyAmount: "1500000000000000" },
  ]);
});

test("non-fixable blockers are reported with nextAction and never auto-fixed or mutated", async (t) => {
  const cases: Array<{ name: string; extraEnv: NodeJS.ProcessEnv; raw: unknown; book?: { balance?: bigint; native?: bigint; allowance?: bigint }; expected: string }> = [
    { name: "insufficient_funds", extraEnv: { RPC_URL_8453: "http://rpc.invalid" }, raw: { operation: "transfer", chainKey: "base", asset: USDC, amount: "5000000", to: OWNER, fix: true }, book: { balance: 1_000_000n }, expected: "insufficient_funds" },
    { name: "insufficient_gas", extraEnv: { RPC_URL_8453: "http://rpc.invalid" }, raw: { operation: "transfer", chainKey: "base", asset: USDC, amount: "5000000", to: OWNER, fix: true }, book: { native: 0n }, expected: "insufficient_gas" },
    { name: "no_signer", extraEnv: { WHALE_SIGNER_KEYSTORE: undefined, RPC_URL_8453: "http://rpc.invalid" }, raw: { operation: "transfer", chainKey: "base", asset: USDC, amount: "5000000", to: OWNER, fix: true }, expected: "no_signer" },
    { name: "chain_disabled", extraEnv: { DISABLED_CHAINS: "base", RPC_URL_8453: "http://rpc.invalid" }, raw: { operation: "transfer", chainKey: "base", asset: USDC, amount: "5000000", to: OWNER, fix: true }, expected: "chain_disabled" },
    { name: "cap_exceeded", extraEnv: { MAX_USD_PER_TRADE: "2", RPC_URL_8453: "http://rpc.invalid" }, raw: { operation: "transfer", chainKey: "base", asset: USDC, amount: "5000000", to: OWNER, fix: true }, expected: "cap_exceeded" },
    { name: "destination_not_allowed", extraEnv: { RPC_URL_8453: "http://rpc.invalid" }, raw: { operation: "transfer", chainKey: "base", asset: USDC, amount: "5000000", to: STRANGER, fix: true }, expected: "destination_not_allowed" },
  ];

  for (const item of cases) {
    const wallet = createWallet(t, item.extraEnv);
    runCaps(wallet.env, { action: "set", chain: "base", values: { perTx: 100 } });
    const capsBefore = readFileSync(wallet.capsFile, "utf8");
    const result = await runReadiness(wallet.env, parseReadiness(item.raw), { readers: fakeReaders({ allowance: 10_000_000n, ...item.book }) });
    assert.equal(result.ready, false, item.name);
    const blocker = result.blockers.find((b) => b.type === item.expected);
    assert.ok(blocker && blocker.nextAction.length > 0, item.name);
    assert.deepEqual(result.fixes, [], item.name);
    assert.equal(readFileSync(wallet.capsFile, "utf8"), capsBefore, item.name);
  }

  const unreadable = createWallet(t, { RPC_URL_8453: "http://rpc.invalid" });
  rmSync(path.join(unreadable.dir, "signer.token"));
  const unreadableResult = await runReadiness(unreadable.env, parseReadiness({ operation: "transfer", chainKey: "base", asset: USDC, amount: "5000000", to: OWNER, fix: true }), { readers: fakeReaders() });
  assert.equal(unreadableResult.ready, false);
  assert.ok(unreadableResult.blockers.some((b) => b.type === "signer_unreachable" && b.nextAction.length > 0));
  assert.deepEqual(unreadableResult.fixes, []);
});

test("MCP ready tool with fix true signs approval and returns ready with fixes", async (t) => {
  const rpc = await startRpcStub(t, { allowance: 0n });
  const prices = await startPriceStub(t);
  const wallet = createWallet(t, { RPC_URL_8453: rpc.url, COINGECKO_API_BASE: prices, ALLOW_HOT_APPROVAL: "true" });

  const queue = await startSignerQueue({ token: TOKEN, port: 0, answerTimeoutMs: 5_000 });
  t.after(() => queue.close());
  const worker = await runSignerWorker(queue, wallet.key, "sign");
  t.after(() => worker.stop());

  const setup = whaleSignerSetup(wallet.env);
  assert.ok(setup);
  const handle = createHandler({ executorUrl: "http://executor.invalid", executorAuthToken: null, env: wallet.env, localSend: localSender(wallet.env, queue, setup) });
  const reply = (await handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "ready", arguments: { operation: "swap", chainKey: "base", asset: USDC, amount: "5000000", router: ROUTER, fix: true } },
  })) as { result: { isError?: boolean; content: { text: string }[] } };

  const text = reply.result.content[0]?.text ?? "";
  assert.equal(reply.result.isError, undefined, text);
  const parsed = JSON.parse(text) as Readiness;
  assert.equal(parsed.ready, true);
  assert.deepEqual(parsed.blockers.map((b) => b.type), ["broadcast_off"]);
  assert.equal(parsed.fixes?.length, 1);
  assert.equal(parsed.fixes?.[0]?.blocker, "allowance_missing");
  assert.equal(parsed.fixes?.[0]?.status, "signed");
  assert.equal(rpc.broadcastAttempts, 0);
});

test("CLI whale ready --fix detects stale_quote and reports fixes end-to-end", async (t) => {
  const rpc = await startRpcStub(t, { allowance: 10_000_000n });
  const prices = await startPriceStub(t);
  const wallet = createWallet(t, { RPC_URL_8453: rpc.url, COINGECKO_API_BASE: prices, QUOTE_TTL_MS: "2000" });

  const env: NodeJS.ProcessEnv = { ...wallet.env, PATH: process.env.PATH };
  const out = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(
      process.execPath,
      [
        CLI,
        "ready",
        "--operation",
        "swap",
        "--chain",
        "base",
        "--asset-address",
        USDC.address,
        "--asset-symbol",
        "USDC",
        "--asset-decimals",
        "6",
        "--amount",
        "5000000",
        "--router",
        ROUTER,
        "--quoted-at-ms",
        "1000",
        "--fix",
      ],
      { env },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });

  assert.equal(out.status, 0, out.stderr);
  const parsed = JSON.parse(out.stdout) as Readiness;
  assert.equal(parsed.ready, false);
  assert.ok(parsed.blockers.some((b) => b.type === "stale_quote"));
  assert.deepEqual(parsed.fixes, [
    { blocker: "stale_quote", status: "skipped", operation: "swap", chainKey: "base", reason: "a swap quote refresh needs buyAsset" },
  ]);
  assert.equal(rpc.broadcastAttempts, 0);
});

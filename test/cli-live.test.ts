import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { liveSendFromCli, parseCommand } from "../src/cli.js";
import { run } from "../src/commands.js";
import { callTool } from "../src/mcp-server.js";
import { bridgeNeedsSigner, type LiveBridge } from "../src/local-bridge.js";
import type { LocalSend } from "../src/local-sends.js";
import type { LocalSignerSession } from "../src/local-signer-session.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
const OWN = `0x${"22".repeat(20)}`;
const ARGS = ["bridge", "--from-chain", "base", "--to-chain", "arbitrum", "--asset", "USDC", "--amount", "10000000", "--to", OWN];
const ORDER: LiveBridge = { kind: "bridge", mode: "live", idempotencyKey: "b1", fromChainKey: "base", destination: { chainKey: "arbitrum", address: OWN }, asset: "USDC", amount: "10000000" };

test("cli bridge stays a dry-run plan unless --live is given", () => {
  assert.deepEqual(parseCommand(ARGS), { kind: "bridge", fromChainKey: "base", destination: { chainKey: "arbitrum", address: OWN }, asset: "USDC", amount: "10000000" });
  assert.deepEqual(parseCommand([...ARGS, "--idempotency-key", "b1"]), parseCommand(ARGS));
});

test("cli bridge --live builds the same order as the mcp bridge tool and needs an idempotency key", () => {
  assert.deepEqual(parseCommand([...ARGS, "--live", "--idempotency-key", "b1"]), ORDER);
  assert.throws(() => parseCommand([...ARGS, "--live"]), /--idempotency-key is required with --live/);
});

test("a cli live bridge without whale-signer is skipped, and a session is closed after its send", async () => {
  assert.equal(await liveSendFromCli(ORDER, {}, () => undefined, async () => null), bridgeNeedsSigner);
  const sent: LocalSend[] = [];
  const lines: string[] = [];
  let closed = 0;
  const session = (send: LocalSignerSession["send"]): LocalSignerSession => ({ send, queueUrl: "http://127.0.0.1:1", close: async () => void closed++ });
  const result = await liveSendFromCli(ORDER, {}, (line) => lines.push(line), async () => session(async (item) => (sent.push(item), { kind: "bridge", status: "signed" }) as never));
  assert.deepEqual([result, sent, closed], [{ kind: "bridge", status: "signed" }, [ORDER], 1]);
  assert.match(lines.join(""), /whale-signer serve --gateway http:\/\/127\.0\.0\.1:1 /);
  await assert.rejects(liveSendFromCli(ORDER, {}, () => undefined, async () => session(async () => Promise.reject(new Error("refused")))), /refused/);
  assert.equal(closed, 2);
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill(), 15_000);
    child.on("close", (status) => (clearTimeout(timer), resolve({ status, stdout, stderr })));
  });
}

test("the cli refuses a live bridge over a set MAX_BRIDGE_USD before it quotes, and closes the signer queue", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-cli-"));
  try {
    const keystore = path.join(dir, "keystore.json");
    writeFileSync(keystore, JSON.stringify({ evmAddress: "0x000000000000000000000000000000000000dEaD", solanaAddress: "11111111111111111111111111111111" }));
    writeFileSync(path.join(dir, "keystore.token"), "t".repeat(40));
    const env = { WHALE_SIGNER_KEYSTORE: keystore, WHALE_SIGNER_PORT: String(await freePort()), OWNER_WITHDRAW_ADDRESSES: OWN, ENABLED_CHAINS: "base,arbitrum", MAX_BRIDGE_USD: "0.000001" };
    const live = await runCli([...ARGS, "--live", "--idempotency-key", "b1"], env);
    assert.equal(live.status, 0, live.stderr);
    const result = JSON.parse(live.stdout) as { kind: string; status: string; reason: string; broadcast: boolean };
    assert.deepEqual([result.kind, result.status, result.broadcast], ["bridge", "skipped", false]);
    assert.match(result.reason, /USD bridge cap$/);
    assert.match(live.stderr, /whale-signer serve --gateway http:\/\/127\.0\.0\.1:/);
    const unsigned = await runCli([...ARGS, "--live", "--idempotency-key", "b1"], { OWNER_WITHDRAW_ADDRESSES: OWN });
    assert.deepEqual([unsigned.status, JSON.parse(unsigned.stdout)], [0, bridgeNeedsSigner]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const BASE_ETH = { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: `0x${"ee".repeat(20)}`, symbol: "ETH", decimals: 18 };
const BASE_USDC = { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 };
const SWAP = ["swap", "--sell-chain", "base", "--sell-address", BASE_ETH.address, "--sell-symbol", "ETH", "--sell-decimals", "18", "--buy-chain", "base", "--buy-address", BASE_USDC.address, "--buy-symbol", "USDC", "--buy-decimals", "6", "--sell-amount", "1000000000000000", "--slippage-bps", "50", "--idempotency-key", "s1"];
const TRANSFER = ["transfer", "--asset-chain", "base", "--asset-address", BASE_ETH.address, "--asset-symbol", "ETH", "--asset-decimals", "18", "--idempotency-key", "t1", "--to", OWN, "--amount", "1000"];

test("cli swap --live and the mcp swap tool hand the same order to the same local send", async () => {
  const sent: LocalSend[] = [];
  const send: LocalSignerSession["send"] = async (item) => (sent.push(item), { kind: "swap", status: "signed" }) as never;
  const order = parseCommand([...SWAP, "--live", "--notional-usd", "4"]);
  assert.ok(order.kind === "swap" && order.mode === "live");
  await liveSendFromCli(order, {}, () => undefined, async () => ({ send, queueUrl: "http://127.0.0.1:1", close: async () => undefined }));
  await callTool({ executorUrl: "http://127.0.0.1:1", executorAuthToken: null, localSend: send }, "swap", { idempotencyKey: "s1", sell: BASE_ETH, buy: BASE_USDC, sellAmount: "1000000000000000", slippageBps: 50, mode: "live", notionalUsd: 4 });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
});

test("cli transfer without --live stays a dry run, and a live transfer or swap without whale-signer is skipped with what to set", async () => {
  const dry = parseCommand(TRANSFER);
  assert.ok(dry.kind === "transfer");
  assert.equal(dry.mode, "dry_run");
  assert.deepEqual(await run(dry), { kind: "transfer", status: "would_send", reason: `dry-run transfer of 1000 to ${OWN}. nothing was broadcast` });
  const live = parseCommand([...TRANSFER, "--live"]);
  assert.ok(live.kind === "transfer" && live.mode === "live");
  const mcp = { executorUrl: "http://127.0.0.1:1", executorAuthToken: null };
  assert.deepEqual(await liveSendFromCli(live, {}, () => undefined), await callTool(mcp, "transfer", { idempotencyKey: "t1", asset: BASE_ETH, to: OWN, amount: "1000", mode: "live" }));
  const swap = parseCommand([...SWAP, "--live", "--notional-usd", "4"]);
  assert.ok(swap.kind === "swap" && swap.mode === "live");
  assert.deepEqual(await liveSendFromCli(swap, {}, () => undefined), { kind: "swap", status: "skipped", reason: "a live swap needs whale-signer. set WHALE_SIGNER_KEYSTORE and run whale-signer serve" });
});

test("a cli live send refuses with a clear message while another process holds the whale-signer port", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-cli-"));
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
  try {
    const keystore = path.join(dir, "keystore.json");
    writeFileSync(keystore, JSON.stringify({ evmAddress: "0x000000000000000000000000000000000000dEaD", solanaAddress: "11111111111111111111111111111111" }));
    writeFileSync(path.join(dir, "keystore.token"), "t".repeat(40));
    const env = { WHALE_SIGNER_KEYSTORE: keystore, WHALE_SIGNER_PORT: String((holder.address() as AddressInfo).port) };
    const live = parseCommand([...TRANSFER, "--live"]);
    assert.ok(live.kind === "transfer" && live.mode === "live");
    await assert.rejects(liveSendFromCli(live, env, () => undefined), /is in use, most likely by the Whale MCP server/);
  } finally {
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI and MCP preserve a destination gas request", async () => {
  const toAsset = "ETH";
  const destination = { ...ORDER, toAsset };
  const args = [...ARGS, "--to-asset", toAsset];
  assert.deepEqual(parseCommand([...args, "--live", "--idempotency-key", ORDER.idempotencyKey]), destination);
  assert.throws(() => parseCommand([...ARGS, "--to-asset"]), /--to-asset/);
  const { kind, mode, idempotencyKey, ...request } = destination;
  assert.deepEqual(parseCommand(args), { kind, ...request });
  const planned: unknown[] = [];
  const sent: LocalSend[] = [];
  const deps = {
    executorUrl: "http://127.0.0.1:1",
    executorAuthToken: null,
    localSend: async (item: LocalSend) => (sent.push(item), {}) as never,
    runCommand: (async (item: unknown) => (planned.push(item), {})) as never,
  };
  await callTool(deps, kind, request);
  await callTool(deps, kind, { ...request, mode, idempotencyKey });
  assert.deepEqual(planned, [{ kind, ...request }]);
  assert.deepEqual(sent, [destination]);
});

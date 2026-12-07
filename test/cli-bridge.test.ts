import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { liveBridgeFromCli, parseCommand } from "../src/cli.js";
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
  assert.equal(await liveBridgeFromCli(ORDER, {}, () => undefined, async () => null), bridgeNeedsSigner);
  const sent: LocalSend[] = [];
  const lines: string[] = [];
  let closed = 0;
  const session = (send: LocalSignerSession["send"]): LocalSignerSession => ({ send, queueUrl: "http://127.0.0.1:1", close: async () => void closed++ });
  const result = await liveBridgeFromCli(ORDER, {}, (line) => lines.push(line), async () => session(async (item) => (sent.push(item), { kind: "bridge", status: "signed" }) as never));
  assert.deepEqual([result, sent, closed], [{ kind: "bridge", status: "signed" }, [ORDER], 1]);
  assert.match(lines.join(""), /whale-signer serve --gateway http:\/\/127\.0\.0\.1:1 /);
  await assert.rejects(liveBridgeFromCli(ORDER, {}, () => undefined, async () => session(async () => Promise.reject(new Error("refused")))), /refused/);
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

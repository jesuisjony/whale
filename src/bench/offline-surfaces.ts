import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { createExecutorApp } from "../executor-server.js";
import { createHandler } from "../mcp-server.js";
import {
  BENCH_OWNER,
  BENCH_TOKEN,
  SELL_USDC,
  USDC_BASE,
  benchConfig,
  dryRunExecutorDeps,
  sampleIntent,
} from "./offline-core.js";
import type { BenchmarkTask } from "./runner.js";

const CLI_ENTRY = fileURLToPath(new URL("../cli.js", import.meta.url));
const MCP_ENTRY = fileURLToPath(new URL("../mcp-server.js", import.meta.url));

function cleanChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (/^(WHALE_BROADCAST|WHALE_GATEWAY_URL|WHALE_API_KEY|WHALE_CREDENTIALS|WHALE_SIGNER_.*|TURNKEY_.*|DATABASE_URL|EXECUTOR_.*|AUTH_TOKEN|ADMIN_TOKEN|HOSTED_.*)$/.test(key)) {
      continue;
    }
    out[key] = value;
  }
  out.WHALE_BROADCAST = "false";
  return out;
}

async function runCliProcess(args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) reject(new Error(`cli exited ${code}: ${stderr.trim().slice(0, 120)}`));
      else resolve(stdout);
    });
  });
}

class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [MCP_ENTRY], { env, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.on("data", (chunk) => {
      this.buffer += String(chunk);
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number };
        if (typeof msg.id === "number") {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
            waiter.resolve(msg);
          }
        }
      }
    });
    this.child.once("exit", (code) => {
      for (const waiter of this.pending.values()) waiter.reject(new Error(`mcp server exited ${code}`));
      this.pending.clear();
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  }

  notify(method: string): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  }

  async initialize(): Promise<void> {
    await this.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "whale-bench", version: "1" } });
    this.notify("notifications/initialized");
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.child.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        this.child.kill("SIGTERM");
        resolve();
      }, 2_000);
      timer.unref();
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function transferToolCall(key: string) {
  return {
    name: "transfer",
    arguments: { idempotencyKey: key, asset: SELL_USDC, to: BENCH_OWNER, amount: "1000000", mode: "dry_run" },
  };
}

function assertMcpTransferReply(reply: unknown, label: string): void {
  const parsed = reply as { result?: { isError?: boolean; content?: { text?: string }[] } };
  if (parsed.result?.isError || !parsed.result?.content?.[0]?.text?.includes("would_send")) {
    throw new Error(`${label} failed`);
  }
}

function mcpWarmInprocTask(): BenchmarkTask {
  const handle = createHandler({
    executorUrl: "http://127.0.0.1:1",
    executorAuthToken: BENCH_TOKEN,
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, live: false }), { status: 200 }),
  });

  return {
    id: "mcp:warm-inproc-dispatch",
    category: "dispatch",
    surface: "mcp",
    mode: "offline",
    defaultIterations: 200,
    defaultWarmup: 20,
    async run(i) {
      assertMcpTransferReply(await handle({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: transferToolCall(`mcp-inproc-${i}`) }), "mcp inproc");
      return 1;
    },
  };
}

function mcpWarmStdioTask(): BenchmarkTask {
  let client: StdioMcpClient | null = null;
  return {
    id: "mcp:warm-stdio-dispatch",
    category: "dispatch",
    surface: "mcp",
    mode: "offline",
    defaultIterations: 30,
    defaultWarmup: 3,
    async setup(ctx) {
      client = new StdioMcpClient(cleanChildEnv(ctx.env));
      await client.initialize();
    },
    async run(i) {
      assertMcpTransferReply(await client!.request("tools/call", transferToolCall(`mcp-stdio-${i}`)), "mcp stdio");
      return 1;
    },
    async teardown() {
      if (client) await client.close();
      client = null;
    },
  };
}

function mcpColdInitCallTask(): BenchmarkTask {
  let childEnv: NodeJS.ProcessEnv = {};
  return {
    id: "mcp:cold-init-call",
    category: "dispatch",
    surface: "mcp",
    mode: "offline",
    defaultIterations: 7,
    defaultWarmup: 1,
    async setup(ctx) {
      childEnv = cleanChildEnv(ctx.env);
    },
    async run(i) {
      const client = new StdioMcpClient(childEnv);
      try {
        await client.initialize();
        assertMcpTransferReply(await client.request("tools/call", transferToolCall(`mcp-cold-${i}`)), "mcp cold");
        return 1;
      } finally {
        await client.close();
      }
    },
  };
}

function cliColdTransferTask(): BenchmarkTask {
  let childEnv: NodeJS.ProcessEnv = {};
  return {
    id: "transfer:cli-cold",
    category: "transfer",
    surface: "cli",
    mode: "offline",
    defaultIterations: 7,
    defaultWarmup: 1,
    async setup(ctx) {
      childEnv = cleanChildEnv(ctx.env);
    },
    async run(i) {
      const out = await runCliProcess(
        [
          "transfer",
          "--idempotency-key",
          `cli-cold-${i}`,
          "--asset-chain",
          "base",
          "--asset-address",
          USDC_BASE,
          "--asset-symbol",
          "USDC",
          "--asset-decimals",
          "6",
          "--to",
          BENCH_OWNER,
          "--amount",
          "1000000",
        ],
        childEnv,
      );
      const parsed = JSON.parse(out) as { status?: string };
      if (parsed.status !== "would_send") throw new Error("cli transfer did not return would_send");
      return 1;
    },
  };
}

function executorHttpTask(
  spec: Pick<BenchmarkTask, "id" | "category" | "defaultIterations" | "defaultWarmup">,
  invoke: (baseUrl: string, iteration: number) => Promise<number>,
): BenchmarkTask {
  let app: FastifyInstance | null = null;
  let baseUrl = "";
  return {
    ...spec,
    surface: "executor",
    mode: "offline",
    async setup() {
      const config = benchConfig();
      app = await createExecutorApp(config, dryRunExecutorDeps(config), null, [], [], false);
      await app.listen({ port: 0, host: "127.0.0.1" });
      baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    },
    run: (iteration) => invoke(baseUrl, iteration),
    async teardown() {
      if (app) await app.close();
      app = null;
    },
  };
}

function executorWarmHttpStatusTask(): BenchmarkTask {
  return executorHttpTask(
    { id: "executor:warm-http-status", category: "dispatch", defaultIterations: 45, defaultWarmup: 5 },
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/status`, { headers: { authorization: `Bearer ${BENCH_TOKEN}` } });
      if (!response.ok) throw new Error(`executor /status returned ${response.status}`);
      const body = (await response.json()) as { live?: boolean };
      if (body.live !== false) throw new Error("executor must stay dry-run");
      return 1;
    },
  );
}

function executorWarmHttpSwapTask(): BenchmarkTask {
  return executorHttpTask(
    { id: "swap:executor-http-dry-run", category: "swap", defaultIterations: 8, defaultWarmup: 2 },
    async (baseUrl, i) => {
      const originalLog = console.log;
      console.log = () => undefined;
      try {
        const response = await fetch(`${baseUrl}/execute`, {
          method: "POST",
          headers: { authorization: `Bearer ${BENCH_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify(sampleIntent(`exec-http-${i}`)),
        });
        if (!response.ok) throw new Error(`executor /execute returned ${response.status}`);
        const report = (await response.json()) as { decision?: string };
        if (report.decision !== "would_send") throw new Error(`unexpected decision ${report.decision}`);
        return 1;
      } finally {
        console.log = originalLog;
      }
    },
  );
}

export function offlineSurfaceTasks(): BenchmarkTask[] {
  return [
    executorWarmHttpSwapTask(),
    cliColdTransferTask(),
    mcpWarmInprocTask(),
    mcpWarmStdioTask(),
    mcpColdInitCallTask(),
    executorWarmHttpStatusTask(),
  ];
}

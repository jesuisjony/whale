import { createHash } from "node:crypto";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { bearerOf } from "../bearer.js";
import { authenticateBearer, type BearerResult } from "./agents.js";
import type { GatewayConfig } from "./config.js";
import type { ExecutorClient } from "./executor-client.js";
import { knownCredentials } from "./known-credentials.js";
import { callHostedTool, HOSTED_TOOLS, type ToolEnv } from "./mcp-tools.js";
import type { Fetch402 } from "./x402.js";
import { listWallets } from "./wallets.js";

export const MCP_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"] as const;
const DEFAULT_VERSION = "2025-03-26";

type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
export type BearerAuth = (token: string) => Promise<BearerResult>;

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function frozenResult(config: GatewayConfig, id: unknown, walletId: string) {
  const page = new URL(`/wallets/${walletId}`, config.publicUrl).toString();
  const text = `This wallet is frozen, so no tool runs. Your sign-in is still valid, so do not sign in again. Ask the wallet owner to unfreeze it at ${page} with a passkey, then call the tool again.`;
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } };
}

function challenge(config: GatewayConfig, reply: FastifyReply, error?: string) {
  const metadata = new URL("/.well-known/oauth-protected-resource/mcp", config.publicUrl).toString();
  const value = `Bearer resource_metadata="${metadata}"${error ? `, error="${error}"` : ""}`;
  return reply.code(401).header("www-authenticate", value).send({ error: "unauthorized" });
}

export function registerMcpRoutes(app: FastifyInstance, deps: { config: GatewayConfig; pool: pg.Pool; executor: ExecutorClient | null; delegated?: ToolEnv["delegated"]; authenticate?: BearerAuth; fetch402?: Fetch402 }): void {
  const { config, pool } = deps;
  const resource = new URL("/mcp", config.publicUrl).toString();
  const authenticate: BearerAuth = deps.authenticate ?? ((token) => authenticateBearer(pool, token, resource));
  const failures = app.createRateLimit({ max: 120, timeWindow: "1 minute" });
  const agentIds = new WeakMap<FastifyRequest, string>();
  const perAgent = app.createRateLimit({ max: 120, timeWindow: "1 minute", keyGenerator: (request) => agentIds.get(request) ?? request.ip });
  const known = knownCredentials();
  const spendAgent = async (request: FastifyRequest, agentId: string) => {
    agentIds.set(request, agentId);
    const limit = await perAgent(request);
    return !limit.isAllowed && limit.isExceeded ? limit.ttlInSeconds : null;
  };
  const inFlight = new Map<string, number>();
  const release = (slot: string) => {
    const left = (inFlight.get(slot) ?? 1) - 1;
    if (left > 0) inFlight.set(slot, left);
    else inFlight.delete(slot);
  };

  app.get("/mcp", async (_request, reply) => reply.code(405).header("allow", "POST").send({ error: "method_not_allowed" }));
  app.delete("/mcp", async (_request, reply) => reply.code(405).header("allow", "POST").send({ error: "method_not_allowed" }));

  const parseErrors = new Set(["FST_ERR_CTP_INVALID_JSON_BODY", "FST_ERR_CTP_EMPTY_JSON_BODY"]);
  const errorHandler = (error: FastifyError, request: FastifyRequest, reply: FastifyReply) =>
    parseErrors.has(error.code) ? reply.code(400).send(rpcError(null, -32700, "parse error")) : app.errorHandler(error, request, reply);

  app.post("/mcp", { config: { rateLimit: false }, errorHandler }, async (request, reply) => {
    // Streamable HTTP servers must refuse foreign browser origins, which is how DNS rebinding reaches them.
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== config.publicUrl.origin) return reply.code(403).send({ error: "origin_not_allowed" });
    const version = request.headers["mcp-protocol-version"];
    if (typeof version === "string" && !(MCP_VERSIONS as readonly string[]).includes(version)) return reply.code(400).send(rpcError(null, -32600, `unsupported MCP-Protocol-Version ${version}`));
    const token = bearerOf(request);
    const digest = token ? createHash("sha256").update(token).digest("base64url") : "";
    const remembered = known.agentOf(digest);
    let slot: string | undefined;
    if (remembered) {
      const wait = await spendAgent(request, remembered);
      if (wait !== null) return reply.code(429).header("retry-after", wait).send({ error: "rate_limit" });
    } else {
      const spent = await failures(request, { increment: false });
      const pending = inFlight.get(spent.key) ?? 0;
      if (!spent.isAllowed && spent.remaining - pending <= 0) return reply.code(429).header("retry-after", spent.ttlInSeconds).send({ error: "rate_limit" });
      slot = spent.key;
      inFlight.set(slot, pending + 1);
    }
    let agent: BearerResult;
    try {
      agent = token ? await authenticate(token) : null;
      if (!agent) {
        known.forget(digest);
        await failures(request);
      }
    } finally {
      if (slot !== undefined) release(slot);
    }
    if (!agent) return challenge(config, reply, token ? "invalid_token" : undefined);
    known.remember(digest, agent);
    const wait = remembered ? null : await spendAgent(request, agent.agentId);
    if (wait !== null) return reply.code(429).header("retry-after", wait).send({ error: "rate_limit" });

    const body = request.body as Rpc | Rpc[] | null;
    if (Array.isArray(body) || typeof body !== "object" || body === null || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      return reply.code(400).send(rpcError(null, -32600, "expected one JSON-RPC 2.0 request"));
    }
    if (body.id === undefined) return reply.code(202).send();
    const params = typeof body.params === "object" && body.params !== null ? (body.params as Record<string, unknown>) : {};

    if (body.method === "initialize") {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : DEFAULT_VERSION;
      const protocolVersion = (MCP_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_VERSIONS[0];
      return {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "whale", version: "0.1.0" },
          instructions: "One wallet, scoped to this agent. Amounts are integers in the token's smallest unit. Hosted sends default to dry_run. Check wallet_status before requesting live execution.",
        },
      };
    }
    if (body.method === "ping") return { jsonrpc: "2.0", id: body.id, result: {} };
    if (body.method === "tools/list") return { jsonrpc: "2.0", id: body.id, result: { tools: HOSTED_TOOLS } };
    if (body.method !== "tools/call") return rpcError(body.id, -32601, "method not found");
    if ("frozen" in agent) return frozenResult(config, body.id, agent.walletId);

    const wallet = (await listWallets(pool, agent.accountId, agent.walletId))[0];
    if (!wallet) return challenge(config, reply, "invalid_token");
    if (wallet.status === "frozen") return frozenResult(config, body.id, wallet.id);
    const name = typeof params.name === "string" ? params.name : "";
    try {
      const outcome = await callHostedTool({ pool, agent, wallet, delegated: deps.delegated, executor: deps.executor, ...(deps.fetch402 ? { fetch402: deps.fetch402 } : {}) }, name, params.arguments === undefined ? {} : params.arguments);
      const text = outcome.ok ? JSON.stringify(outcome.value) : outcome.error;
      return { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }], isError: !outcome.ok } };
    } catch (error) {
      request.log.warn({ err: error }, "hosted tool failed");
      return { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "the tool failed. Try again later" }], isError: true } };
    }
  });
}

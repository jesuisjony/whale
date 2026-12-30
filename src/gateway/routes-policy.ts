import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import type { GatewayConfig } from "./config.js";
import { perMinute, requireSession } from "./http.js";
import { assertionPayload } from "./passkeys.js";
import { applyDueChanges, cancelPendingChange, changeAgentLimits, changePolicy, freezeWallets, pendingChange, setWalletLive, unfreezeWallet } from "./policy-changes.js";
import { agentLimitsSchema, walletPolicySchema } from "./policy.js";

const idParam = z.object({ id: z.uuid() });
const changeBody = z.object({ baseVersion: z.number().int().min(1), document: walletPolicySchema, assertion: assertionPayload.optional() }).strict();
const limitsBody = z.object({ limits: agentLimitsSchema, assertion: assertionPayload.optional() }).strict();
const liveBody = z.object({ live: z.boolean(), assertion: assertionPayload }).strict();
const unfreezeBody = z.object({ assertion: assertionPayload }).strict();
const REFUSED_STATUS: Record<string, number> = { not_found: 404, stale: 409, wallet_frozen: 409, wallet_not_ready: 409, kill_switch: 409, step_up_required: 428, step_up_failed: 403 };

function idOf(request: FastifyRequest): string | null {
  const parsed = idParam.safeParse(request.params);
  return parsed.success ? parsed.data.id : null;
}

function refuseChange(reply: FastifyReply, result: { refused: string; detail?: string }) {
  return reply.code(REFUSED_STATUS[result.refused] ?? 400).send({ error: result.refused, detail: result.detail });
}

export function registerPolicyRoutes(app: FastifyInstance, deps: { config: GatewayConfig; pool: pg.Pool; now?: () => number }): void {
  const { config, pool } = deps;
  const now = deps.now ?? Date.now;

  async function walletRequest<T>(request: FastifyRequest, reply: FastifyReply, schema: z.ZodType<T>) {
    const session = await requireSession(pool, request, reply);
    if (!session) return null;
    const walletId = idOf(request);
    const body = schema.safeParse(request.body);
    if (!walletId || !body.success) {
      await reply.code(400).send({ error: "invalid_request" });
      return null;
    }
    return { accountId: session.accountId, walletId, body: body.data };
  }

  app.get("/api/wallets/:id/policy/pending", { config: perMinute(30) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    const walletId = idOf(request);
    if (!walletId) return reply.code(404).send({ error: "not_found" });
    await applyDueChanges(pool, deps.now?.());
    return { pending: await pendingChange(pool, session.accountId, walletId) };
  });

  // A widening without an assertion answers 428 so the client knows to ask for a step-up bound to this document.
  app.put("/api/wallets/:id/policy", { config: perMinute(10) }, async (request, reply) => {
    const input = await walletRequest(request, reply, changeBody);
    if (!input) return reply;
    const { accountId, walletId, body } = input;
    const result = await changePolicy(pool, config, { accountId, walletId, baseVersion: body.baseVersion, document: body.document, assertion: body.assertion ?? null }, deps.now?.());
    if ("refused" in result) return refuseChange(reply, result);
    return result;
  });

  app.put("/api/agents/:id/limits", { config: perMinute(10) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    const agentId = idOf(request);
    const body = limitsBody.safeParse(request.body);
    if (!agentId || !body.success) return reply.code(400).send({ error: "invalid_request" });
    const result = await changeAgentLimits(pool, config, { accountId: session.accountId, agentId, limits: body.data.limits, assertion: body.data.assertion ?? null }, deps.now?.());
    if ("refused" in result) return refuseChange(reply, result);
    return result;
  });

  app.delete("/api/wallets/:id/policy/pending", async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    const walletId = idOf(request);
    if (!walletId || !(await cancelPendingChange(pool, session.accountId, walletId, now()))) return reply.code(404).send({ error: "not_found" });
    return reply.code(204).send();
  });

  app.post("/api/wallets/:id/freeze", async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    const walletId = idOf(request);
    if (!walletId || (await freezeWallets(pool, session.accountId, walletId, now())) === 0) return reply.code(404).send({ error: "not_found" });
    return { status: "frozen" };
  });

  app.post("/api/account/freeze", async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    return { frozen: await freezeWallets(pool, session.accountId, null, now()) };
  });

  app.put("/api/wallets/:id/live", { config: perMinute(10) }, async (request, reply) => {
    const input = await walletRequest(request, reply, liveBody);
    if (!input) return reply;
    const { accountId, walletId, body } = input;
    const result = await setWalletLive(pool, config, { accountId, walletId, ...body }, now());
    if ("refused" in result) return refuseChange(reply, result);
    return result;
  });

  app.post("/api/wallets/:id/unfreeze", { config: perMinute(10) }, async (request, reply) => {
    const input = await walletRequest(request, reply, unfreezeBody);
    if (!input) return reply;
    const { accountId, walletId, body } = input;
    const result = await unfreezeWallet(pool, config, accountId, walletId, body.assertion, now());
    if (result !== true) return reply.code(403).send({ error: "unfreeze_refused", detail: result });
    return { status: "unfrozen" };
  });
}

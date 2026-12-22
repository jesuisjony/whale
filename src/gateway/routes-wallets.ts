import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { chainByKey } from "../chains.js";
import type { ExecutorClient } from "./executor-client.js";
import { createAgent, listAgents, revokeAgent, rotateApiKey } from "./agents.js";
import { perMinute, requireSession } from "./http.js";
import { ACTIONS, agentLimitsSchema, HOSTED_CHAINS, limitsWithin, walletPolicySchema } from "./policy.js";
import { AVAILABLE_LEVELS, createWallet, LEVELS, listWallets } from "./wallets.js";

const NO_AGENT = "00000000-0000-0000-0000-000000000000";
const balanceResult = z.object({
  kind: z.literal("balance"),
  holdings: z.array(z.object({ symbol: z.string().min(1), amount: z.number().nonnegative() })),
  reason: z.never().optional(),
});

const avatarBody = z.object({ avatarId: z.int().min(1).max(12) }).strict();
const idParam = z.object({ id: z.uuid() });
const label = z.string().trim().min(1).max(64);
const createWalletBody = z.object({ label, level: z.enum(LEVELS), actions: walletPolicySchema.shape.actions.refine((items) => new Set(items).size === items.length).optional() }).strict();
const createAgentBody = z.object({ name: label, limits: agentLimitsSchema }).strict();

function idOf(request: FastifyRequest): string | null {
  const parsed = idParam.safeParse(request.params);
  return parsed.success ? parsed.data.id : null;
}

function notFound(reply: FastifyReply) {
  return reply.code(404).send({ error: "not_found" });
}

export function registerWalletRoutes(app: FastifyInstance, pool: pg.Pool, passkeyWalletsConfigured: boolean, executor: ExecutorClient | null = null): void {
  async function ownedWallet(request: FastifyRequest, reply: FastifyReply) {
    const session = await requireSession(pool, request, reply);
    if (!session) return null;
    const id = idOf(request);
    const wallet = id ? (await listWallets(pool, session.accountId, id))[0] : undefined;
    if (wallet) return { session, wallet };
    notFound(reply);
    return null;
  }

  app.get("/api/meta", async () => ({ passkeyWalletsConfigured, hostedChains: HOSTED_CHAINS, actions: ACTIONS, levels: LEVELS, availableLevels: AVAILABLE_LEVELS }));

  app.post("/api/me/avatar", { config: perMinute(30) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    const body = avatarBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_request" });
    await pool.query("UPDATE accounts SET avatar_id = $1 WHERE id = $2", [body.data.avatarId, session.accountId]);
    return body.data;
  });

  app.post("/api/wallets/:id/avatar", { config: perMinute(30) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    const id = idOf(request);
    if (!id) return notFound(reply);
    const body = avatarBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_request" });
    const updated = await pool.query(
      "UPDATE wallets SET avatar_id = $1 WHERE id = $2 AND account_id = $3 AND status <> 'archived'",
      [body.data.avatarId, id, session.accountId],
    );
    if (!updated.rowCount) return notFound(reply);
    return body.data;
  });

  app.get("/api/wallets", async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    return { wallets: await listWallets(pool, session.accountId) };
  });

  app.post("/api/wallets", { config: perMinute(10) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    const body = createWalletBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_request" });
    const created = await createWallet(pool, session.accountId, body.data);
    if ("refused" in created) return reply.code(409).send({ error: created.refused });
    return reply.code(201).send((await listWallets(pool, session.accountId, created.walletId))[0]);
  });

  app.get("/api/wallets/:id/balance", { config: perMinute(10) }, async (request, reply) => {
    const owner = await ownedWallet(request, reply);
    if (!owner) return reply;
    const { session, wallet } = owner;
    if (!executor) return reply.code(503).send({ error: "balance_unavailable" });
    const networks = await Promise.all(HOSTED_CHAINS.flatMap((chain) => {
      const family = chainByKey(chain)?.chain.kind;
      const address = wallet.addresses.find((entry) => entry.family === family)?.address;
      if (!address) return [];
      return executor.run({
        accountId: session.accountId, walletId: wallet.id, agentId: NO_AGENT,
        command: { kind: "balance", chainKey: chain, address },
      }).then((value) => ({ chain, holdings: balanceResult.safeParse(value).data?.holdings ?? null }))
        .catch(() => ({ chain, holdings: null }));
    }));
    return { networks };
  });

  app.get("/api/wallets/:id/agents", async (request, reply) => {
    const owner = await ownedWallet(request, reply);
    if (!owner) return reply;
    const { session, wallet } = owner;
    return { agents: await listAgents(pool, session.accountId, wallet.id) };
  });

  app.post("/api/wallets/:id/agents", { config: perMinute(10) }, async (request, reply) => {
    const owner = await ownedWallet(request, reply);
    if (!owner) return reply;
    const { session, wallet } = owner;
    const body = createAgentBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "invalid_request" });
    const outside = limitsWithin(body.data.limits, wallet.policy);
    if (outside) return reply.code(400).send({ error: "limits_outside_policy", detail: outside });
    const created = await createAgent(pool, { accountId: session.accountId, walletId: wallet.id, name: body.data.name, limits: body.data.limits });
    if ("refused" in created) return reply.code(409).send({ error: created.refused });
    const { agentId, apiKey } = created;
    return reply.code(201).send({ agentId, apiKey, note: "This key is shown once. Whale stores only its hash." });
  });

  app.post("/api/agents/:id/rotate", { config: perMinute(10) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    const agentId = idOf(request);
    const apiKey = agentId ? await rotateApiKey(pool, session.accountId, agentId) : null;
    if (!apiKey) return notFound(reply);
    return { agentId, apiKey, note: "The old key stopped working. This key is shown once." };
  });

  app.post("/api/agents/:id/revoke", { config: perMinute(10) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    const agentId = idOf(request);
    if (!agentId || !(await revokeAgent(pool, session.accountId, agentId))) return notFound(reply);
    return reply.code(204).send();
  });
}

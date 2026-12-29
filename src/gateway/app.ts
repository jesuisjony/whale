import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { gatewaySecrets, type GatewayConfig } from "./config.js";
import { googleKeys, type KeySource } from "./google.js";
import { executorClient, type ExecutorClient } from "./executor-client.js";
import type { Fetch402 } from "./x402.js";
import { gatewayApp } from "./http.js";
import { registerMcpRoutes } from "./mcp-http.js";
import { registerAuthRoutes } from "./routes-auth.js";
import { activeDelegation, registerEnclaveRoutes } from "./enclave.js";
import { registerApprovalRoutes } from "./routes-approvals.js";
import { registerWebhookRoutes } from "./routes-webhooks.js";
import { registerSignerRoutes } from "./routes-signers.js";
import { registerOAuthRoutes } from "./routes-oauth.js";
import { registerDeviceRoutes } from "./routes-device.js";
import { delegationFromEnv, turnkeyParentFromEnv, type DelegationConfig, type TurnkeyParent } from "./turnkey.js";
import { registerPasskeyRoutes } from "./routes-passkeys.js";
import { registerPolicyRoutes } from "./routes-policy.js";
import { registerWalletRoutes } from "./routes-wallets.js";
import { registerStatic } from "./static.js";
import type { MetadataFetch } from "./oauth-clients.js";

export type GatewayDeps = {
  config: GatewayConfig;
  pool: pg.Pool;
  fetchImpl?: typeof fetch;
  keys?: KeySource;
  now?: () => number;
  logger?: boolean;
  executor?: ExecutorClient | null;
  fetch402?: Fetch402;
  fetchDocument?: MetadataFetch;
  turnkey?: TurnkeyParent | null;
  delegation?: DelegationConfig | null;
  webDir?: string;
  signerPollMs?: number;
};

export async function buildGateway(deps: GatewayDeps): Promise<FastifyInstance> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const app = await gatewayApp(deps.config, { logger: deps.logger ?? true, secrets: gatewaySecrets(deps.config) });
  app.get("/health", async () => ({ ok: true }));
  registerAuthRoutes(app, { config: deps.config, pool: deps.pool, fetchImpl, keys: deps.keys ?? googleKeys(fetchImpl, now), now });
  const turnkey = deps.turnkey !== undefined ? deps.turnkey : turnkeyParentFromEnv(process.env);
  const delegation = deps.delegation !== undefined ? deps.delegation : delegationFromEnv(process.env);
  const executor = deps.executor ?? (deps.config.executor ? executorClient(deps.config.executor, fetchImpl, delegation?.delegatePublicKey) : null);
  registerWalletRoutes(app, deps.pool, Boolean(turnkey && delegation), executor);
  registerPasskeyRoutes(app, { config: deps.config, pool: deps.pool, now });
  registerPolicyRoutes(app, { config: deps.config, pool: deps.pool, now: deps.now });
  registerApprovalRoutes(app, { config: deps.config, pool: deps.pool, now });
  registerWebhookRoutes(app, { config: deps.config, pool: deps.pool });
  registerSignerRoutes(app, { config: deps.config, pool: deps.pool, now, ...(deps.signerPollMs ? { pollMs: deps.signerPollMs } : {}) });
  registerEnclaveRoutes(app, {
    config: deps.config,
    pool: deps.pool,
    turnkey,
    delegation,
  });
  registerOAuthRoutes(app, { config: deps.config, pool: deps.pool, now, ...(deps.fetchDocument ? { fetchDocument: deps.fetchDocument } : {}) });
  registerDeviceRoutes(app, { config: deps.config, pool: deps.pool, now });
  const delegated = async (accountId: string, walletId: string) => {
    if (!turnkey || !delegation) return false;
    const verdict = await activeDelegation(deps.pool, turnkey, delegation, accountId, walletId);
    return verdict !== null && "delegateUserId" in verdict;
  };
  registerMcpRoutes(app, { delegated, config: deps.config, pool: deps.pool, ...(deps.fetch402 ? { fetch402: deps.fetch402 } : {}), executor });
  if (deps.webDir !== undefined) registerStatic(app, deps.webDir);
  return app;
}

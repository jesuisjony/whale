import { liveEnabled, liveReservation, readyForWallet, type LiveExecutor } from "./hosted-reservation.js";
import { chainByKey } from "../chains.js";
import { bridgeDestinations, listWallets } from "../gateway/wallets.js";
import { poolFor } from "../spend.js";
import { bridgeLimits } from "../rebalance.js";
import { hostedBalance } from "./hosted-balance.js";
import { hostedRead } from "./hosted-reads.js";
import { hostedBinance } from "./hosted-binance.js";
import type { FastifyInstance } from "fastify";
import type { CommandDeps, WalletCommand, WalletResult } from "../commands.js";
import { DRY_RUN_SWAP_REASON, run } from "../commands.js";
import { HOSTED_SEND_GRACE_MS, hostedReportRequestSchema, hostedRequestSchema, walletCommandOf, type HostedCommand, type HostedRequest } from "../hosted-commands.js";
import { bearerOf } from "../bearer.js";
import { anyTokenMatches } from "../http.js";
import { hostedJournal } from "./hosted-journal.js";
import { cachedNetworkCosts, envCostReaders, skippedNetworks, type CostReaders } from "../network-costs.js";

export const HOSTED_TOKEN_ENV = "HOSTED_SERVICE_TOKEN";

// The gateway's token can only reach this route. It is a different secret from the executor bearer, so a gateway
// compromise cannot call /execute or /rebalance.
export function hostedServiceToken(env: NodeJS.ProcessEnv, executorTokens: readonly string[]): string | null {
  const token = env[HOSTED_TOKEN_ENV]?.trim();
  if (token === undefined) return null;
  if (token.length < 32) throw new Error(`${HOSTED_TOKEN_ENV} must be at least 32 characters`);
  if (executorTokens.includes(token)) throw new Error(`${HOSTED_TOKEN_ENV} must differ from EXECUTOR_AUTH_TOKEN`);
  return token;
}

async function defaultDeps(command: WalletCommand, hosted: HostedCommand): Promise<CommandDeps> {
  if (command.kind === "balance") return { readBalance: (key, address) => hostedBalance(process.env, key, address) };
  if (hosted.kind === "bridge") {
    const [{ fetchBridgeQuotes }, { loadConfig }] = await Promise.all([import("../aggregators.js"), import("../config.js")]);
    const config = loadConfig(process.env);
    return {
      bridge: {
        policy: {
          ...bridgeLimits(config),
          allowlist: [],
          senders: [],
        },
        quotes: (route) => fetchBridgeQuotes(config, route, fetch, "plan"),
      },
    };
  }
  const { commandDeps } = await import("../command-callers.js");
  return commandDeps(process.env, command);
}

export function registerHostedRoutes(
  app: FastifyInstance,
  options: { live?: LiveExecutor; token: string; databaseUrl?: string | null; now?: () => number; depsFor?: (command: WalletCommand, hosted: HostedCommand) => Promise<CommandDeps>; costReaders?: CostReaders },
): void {
  const depsFor = options.depsFor ?? defaultDeps;
  const costReaders = options.costReaders ?? envCostReaders(process.env);
  const journal = options.databaseUrl ? hostedJournal(options.databaseUrl) : null;
  const now = options.now ?? Date.now;
  const answer = async (hosted: HostedCommand, scope: Pick<HostedRequest, "accountId" | "walletId" | "agentId">): Promise<WalletResult | (Extract<WalletResult, { kind: "bridge" }> & { broadcast: false })> => {
    const command = walletCommandOf(hosted);
    const deps = await depsFor(command, hosted);
    let bridge = deps.bridge;
    if (hosted.kind === "bridge" && bridge && options.databaseUrl) {
      const [wallet] = await listWallets(await poolFor(options.databaseUrl), scope.accountId, scope.walletId, scope.agentId);
      const onChain = (chainKey: string, addresses: readonly { family: string; address: string }[]) =>
        addresses.filter((entry) => entry.family === chainByKey(chainKey)?.chain.kind).map(({ address }) => ({ chainKey, address }));
      const allowlist = onChain(hosted.toChainKey, wallet ? bridgeDestinations(wallet) : []);
      const senders = onChain(hosted.fromChainKey, wallet?.addresses ?? []);
      bridge = { ...bridge, policy: { ...bridge.policy, allowlist, senders } };
    }
    const result = await run(command, {
      ...(deps.swapLimits ? { swapLimits: deps.swapLimits } : {}),
      ...(deps.paperSell ? { paperSell: deps.paperSell } : {}),
      ...(deps.quote ? { quote: deps.quote } : {}),
      ...(deps.readBalance ? { readBalance: deps.readBalance } : {}),
      ...(bridge ? { bridge } : {}),
    });
    if (hosted.kind === "bridge" && result.kind === "bridge") return { ...result, broadcast: false };
    if (hosted.kind !== "swap" || result.kind !== "quote") return result;
    return result.status === "quoted"
      ? { kind: "swap", status: "would_swap", quote: result.quote, reason: DRY_RUN_SWAP_REASON }
      : { kind: "swap", status: "skipped", quote: null, reason: result.reason };
  };
  const perAccount = app.createRateLimit({ max: 600, timeWindow: "1 minute", keyGenerator: (request) => (request.body as HostedRequest).accountId });
  app.post("/hosted/live", async (request, reply) => {
    if (!anyTokenMatches(bearerOf(request), [options.token])) return reply.code(401).send({ error: "unauthorized" });
    const live = options.live;
    if (!options.databaseUrl || !liveEnabled(live)) return { live: false };
    return { live: await readyForWallet(options.databaseUrl, live, request.body).catch(() => false) };
  });
  app.post("/hosted/commands", { config: { rateLimit: false } }, async (request, reply) => {
    if (!anyTokenMatches(bearerOf(request), [options.token])) return reply.code(401).send({ error: "unauthorized" });
    const parsed = hostedRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid or unsupported hosted command" });
    const limit = await perAccount(request);
    if (!limit.isAllowed && limit.isExceeded) return reply.code(429).header("retry-after", limit.ttlInSeconds).send({ error: "rate limit" });
    const { command, issuedAt, ...scope } = parsed.data;
    if (command.kind === "binance_perp") return hostedBinance(command.input, scope.walletId);
    if (command.kind === "verify_tx" || command.kind === "portfolio" || command.kind === "perp_positions") return hostedRead(command);
    if (command.kind === "costs") return { kind: "costs", networks: await cachedNetworkCosts(command.chainKeys, costReaders), skipped: skippedNetworks(command.chainKeys) };
    if (command.kind !== "swap" && command.kind !== "transfer" && command.kind !== "bridge") return answer(command, scope);
    if ("mode" in command && command.mode === "live" && !liveEnabled(options.live)) return reply.code(400).send({ error: "hosted live execution is disabled" });
    if (issuedAt === undefined) return reply.code(400).send({ error: "a hosted send needs issuedAt" });
    if (now() - Date.parse(issuedAt) > HOSTED_SEND_GRACE_MS) return reply.code(403).send({ error: "the request is older than the gateway waits for it" });
    if (!journal) return reply.code(403).send({ error: "hosted sends need the executor's DATABASE_URL" });
    const key = { ...scope, idempotencyKey: command.idempotencyKey };
    return app.drain.track(async () => {
      const started = await journal.start(key, command, issuedAt);
      if (started.kind === "executed") return started.value;
      if (started.kind === "in_progress") return reply.code(409).send({ error: "this send is still running" });
      if (started.kind === "refused") return reply.code(403).send({ error: "the gateway already settled this request" });
      if (started.kind === "conflict") return reply.code(400).send({ error: "this idempotencyKey was used for a different command" });
      if ("mode" in command && command.mode === "live") {
        const live = options.live;
        const grant = liveEnabled(live) && options.databaseUrl ? await liveReservation(options.databaseUrl, live, key, command, issuedAt) : null;
        if (!grant || !liveEnabled(live)) {
          await journal.abandon(key);
          return reply.code(403).send({ error: "live reservation or signer policy refused" });
        }
        const value = await live.send(command, grant.usd, grant.sender, key.agentId);
        await journal.finish(key, value);
        return value;
      }
      const value = await answer(command, scope).catch(async (error: unknown) => {
        await journal.abandon(key);
        throw error;
      });
      await journal.finish(key, value);
      return value;
    });
  });
  app.post("/hosted/reports", { config: { rateLimit: false } }, async (request, reply) => {
    if (!anyTokenMatches(bearerOf(request), [options.token])) return reply.code(401).send({ error: "unauthorized" });
    const parsed = hostedReportRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid request" });
    if (!journal) return reply.code(503).send({ error: "this executor keeps no hosted send journal" });
    return journal.report(parsed.data);
  });
}

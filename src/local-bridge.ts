import { fetchBridgeQuotes, firmBridgeCall } from "./aggregators/bridge.js";
import { executeBridge, viemBridgeReads, type BridgeExecution, type BridgeOrder, type SignedBridgeTx } from "./bridge/execute.js";
import { bridgeSpend } from "./bridge/spend.js";
import { bridgeStatus } from "./bridge/status.js";
import { defaultIo, evmContext, rpcsFor } from "./broadcast/shared.js";
import type { AppConfig } from "./config.js";
import type { TxRecord } from "./domain.js";
import { perTxRefusal } from "./caps.js";
import type { TransactionSigner } from "./managed-signer.js";
import type { PriceOf } from "./prices.js";
import { bridgeLimits, bridgeRoute, chainAddresses, isExecutableBridge, planRebalance, type BridgeQuote, type BridgeRoute } from "./rebalance.js";
import { bridgeNeedsSigner, liveBridgeSchema, type LiveBridge } from "./schemas.js";
import { screenToken } from "./screening.js";
import type { SpendJournal } from "./spend.js";
import { sendBlock, type SupportTier } from "./support.js";
import type { SignerJobRecord } from "./whale-signer.js";

export { bridgeNeedsSigner, liveBridgeSchema, type LiveBridge };

export type LiveBridgeResult = {
  kind: "bridge";
  status: "signed" | "sent" | "skipped";
  reason: string;
  provider: string | null;
  broadcast: boolean;
  jobs: SignerJobRecord[];
  txs: SignedBridgeTx[] | TxRecord[];
};

export type BridgeRunner = {
  quotes(route: BridgeRoute): Promise<BridgeQuote[]>;
  execute(order: BridgeOrder): Promise<BridgeExecution>;
};

export type LiveBridgeEnv = {
  config: AppConfig;
  owner: string;
  reservedUsd?: number;
  priceOf?: PriceOf;
  tierFor: ((chainKey: string) => SupportTier) | undefined;
  jobs: SignerJobRecord[];
  runner: BridgeRunner;
};

export async function liveBridge(env: LiveBridgeEnv, command: LiveBridge): Promise<LiveBridgeResult> {
  const { config, jobs } = env;
  const skip = (reason: string): LiveBridgeResult => ({ kind: "bridge", status: "skipped", reason, provider: null, broadcast: false, jobs, txs: [] });
  for (const chainKey of [command.fromChainKey, command.destination.chainKey]) {
    const blocked = sendBlock("live", env.tierFor, chainKey, config.enabledChainKeys, false);
    if (blocked) return skip(blocked);
  }
  const allowlist = chainAddresses(config.enabledChainKeys, config.withdrawAllowlist);
  const policy = {
    ...bridgeLimits(config, fetch, env.priceOf),
    allowlist,
    senders: chainAddresses(config.enabledChainKeys, [env.owner]),
  };
  const resolved = await bridgeRoute(command, policy);
  if (resolved.kind === "refused") return skip(resolved.reason);
  const { route } = resolved;
  if (env.reservedUsd !== undefined && route.amountInUsd > env.reservedUsd) return skip("bridge exceeds the reservation");
  const overTrade = perTxRefusal(config, command.fromChainKey, route.amountInUsd);
  if (overTrade) return skip(overTrade);
  const quotes = (await env.runner.quotes(route)).filter((quote) => quote.executable && isExecutableBridge(quote.provider));
  const plan = planRebalance({ quotes, maxBridgeUsd: config.maxBridgeUsd, maxFeeBps: config.maxBridgeFeeBps, spentBridgeUsd: 0, dailyBridgeCap: config.dailyBridgeUsdCap, ownAddresses: allowlist, allowlist });
  if (plan.kind === "skip") return skip(quotes.length === 0 ? "no LI.FI or Across route. Relay is quote-only" : plan.reason);
  const result = await env.runner.execute({ idempotencyKey: command.idempotencyKey, route, provider: plan.quote.provider });
  if (result.status === "skipped") return skip(result.reason);
  return { kind: "bridge", status: result.status, reason: result.reason, provider: result.provider, broadcast: result.status === "sent", jobs, txs: result.txs };
}

export type BridgeRunnerInput = {
  config: AppConfig;
  signer: TransactionSigner;
  journal: SpendJournal;
  secrets: readonly string[];
  recordTx: (key: string, tx: TxRecord) => Promise<void>;
};

export function bridgeRunner(input: BridgeRunnerInput): BridgeRunner {
  const { config } = input;
  return {
    quotes: (route) => fetchBridgeQuotes(config, route),
    async execute(order) {
      const chainKey = order.route.source.chainKey;
      const rpcs = rpcsFor(config, chainKey);
      if (rpcs.length === 0) return { status: "skipped", reason: `no RPC is configured for ${chainKey}` };
      const key = `bridge:${order.idempotencyKey}`;
      const evm = evmContext({ config, signer: input.signer, io: defaultIo(config), onTx: (tx) => input.recordTx(key, tx), fetchImpl: fetch, secrets: input.secrets }, chainKey, rpcs);
      return executeBridge(
        {
          evm,
          reads: viemBridgeReads(evm.chainId, rpcs),
          firm: (provider, route) => firmBridgeCall(config, provider, route),
          screen: (token) => screenToken(config, token),
          spend: bridgeSpend(input.journal, config.dailyBridgeUsdCap, chainKey),
          status: (lookup) => bridgeStatus(config, lookup),
          broadcast: config.live,
          trackTimeoutMs: 0,
        },
        order,
      );
    },
  };
}

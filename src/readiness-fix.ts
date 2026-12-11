import { fetchBridgeQuotes } from "./aggregators/bridge.js";
import { bridgePolicy, commandDeps } from "./command-callers.js";
import { run, type WalletCommand } from "./commands.js";
import { configSecrets, loadConfig, loadEnvConfig } from "./config.js";
import type { LocalSend, LocalSendOutcome } from "./local-sends.js";
import { readiness, rpcReaders, type ReadinessReaders } from "./readiness-facts.js";
import type { Readiness, ReadinessFix, ReadinessRequest } from "./readiness.js";
import { bridgeRoute, planRebalance } from "./rebalance.js";
import { redactError } from "./redact.js";
import { whaleSignerSetup } from "./whale-signer.js";

export type QuoteRefresh = { quotedAtMs: number; provider: string | null; buyAmount: string | null };

export type ReadinessFixDeps = {
  readers?: Partial<ReadinessReaders>;
  localSend?: (command: LocalSend) => Promise<LocalSendOutcome>;
  refreshQuote?: (env: NodeJS.ProcessEnv, request: ReadinessRequest) => Promise<QuoteRefresh | null>;
  now?: () => number;
};

function allowanceKey(chainKey: string, token: string, spender: string): string {
  return `${chainKey}:${token.toLowerCase()}:${spender.toLowerCase()}`;
}

async function defaultRefreshQuote(env: NodeJS.ProcessEnv, request: ReadinessRequest, now: () => number): Promise<QuoteRefresh | null> {
  if (request.operation === "swap") {
    if (!request.buyAsset) return null;
    const quoteCmd: WalletCommand = {
      kind: "quote",
      sell: { chain: request.chain.chain, chainKey: request.chain.key, address: request.asset.address, symbol: request.asset.symbol, decimals: request.asset.decimals },
      buy: { chain: request.chain.chain, chainKey: request.chain.key, address: request.buyAsset.address, symbol: request.buyAsset.symbol, decimals: request.buyAsset.decimals },
      sellAmount: request.amount.toString(),
      taker: null,
      slippageBps: request.slippageBps,
    };
    const result = await run(quoteCmd, commandDeps(env, quoteCmd));
    if (result.kind !== "quote" || result.status !== "quoted") return null;
    return { quotedAtMs: now(), provider: result.quote.provider ?? null, buyAmount: result.quote.buyAmount };
  }
  if (request.operation === "bridge") {
    if (!request.toChain || !request.to) return null;
    const config = loadConfig(env);
    let signerEvm: string | undefined;
    try {
      signerEvm = whaleSignerSetup(env)?.evmAddress;
    } catch {
      signerEvm = undefined;
    }
    const policy = bridgePolicy(env, config, signerEvm ? [signerEvm] : []);
    const resolved = bridgeRoute(
      { fromChainKey: request.chain.key, destination: { chainKey: request.toChain.key, address: request.to }, asset: request.asset.symbol, amount: request.amount.toString() },
      policy,
    );
    if (resolved.kind === "refused") return null;
    const quotes = (await fetchBridgeQuotes(config, resolved.route)).filter((quote) => quote.provider === "lifi" || quote.provider === "across");
    const plan = planRebalance({
      quotes,
      maxBridgeUsd: config.maxBridgeUsd,
      maxFeeBps: config.maxBridgeFeeBps,
      spentBridgeUsd: 0,
      dailyBridgeCap: config.dailyBridgeUsdCap,
      ownAddresses: policy.allowlist,
      allowlist: policy.allowlist,
    });
    if (plan.kind === "skip") return null;
    return { quotedAtMs: now(), provider: plan.quote.provider, buyAmount: null };
  }
  return null;
}

export async function runReadiness(env: NodeJS.ProcessEnv, request: ReadinessRequest, deps: ReadinessFixDeps = {}): Promise<Readiness> {
  const initial = await readiness(env, request, deps.readers);
  if (!request.fix) return initial;
  const now = deps.now ?? Date.now;
  const fixes: ReadinessFix[] = [];
  const signedAllowances = new Map<string, bigint>();
  let nextRequest = request;
  const envConfig = loadEnvConfig(env);
  const secrets = configSecrets(envConfig).filter((secret) => secret.length >= 8);
  const hasBlocker = (type: string) => initial.blockers.some((blocker) => blocker.type === type);
  const sourceChainDisabled = initial.blockers.some((blocker) => blocker.type === "chain_disabled" && blocker.chainKey === request.chain.key);

  const allowanceBlocker = initial.blockers.find((blocker) => blocker.type === "allowance_missing");
  if (allowanceBlocker && !hasBlocker("no_signer") && !hasBlocker("signer_unreachable") && !sourceChainDisabled) {
    const spender = request.router ?? (allowanceBlocker.spenders.length === 1 ? allowanceBlocker.spenders[0] : null);
    if (!spender) {
      fixes.push({ blocker: "allowance_missing", status: "skipped", chainKey: allowanceBlocker.chainKey, token: allowanceBlocker.token, spender: null, amount: allowanceBlocker.needed, reason: "pass router to name which spender to approve" });
    } else if (!deps.localSend) {
      fixes.push({ blocker: "allowance_missing", status: "skipped", chainKey: allowanceBlocker.chainKey, token: allowanceBlocker.token, spender, amount: allowanceBlocker.needed, reason: "whale-signer session is not available" });
    } else {
      const idempotencyKey = `ready-approve:${allowanceBlocker.chainKey}:${allowanceBlocker.token.toLowerCase()}:${spender.toLowerCase()}:${allowanceBlocker.needed}`;
      try {
        const result = await deps.localSend({
          kind: "approve",
          idempotencyKey,
          chainKey: allowanceBlocker.chainKey,
          token: allowanceBlocker.token,
          spender,
          amount: allowanceBlocker.needed,
        });
        if (result.kind === "approve" && (result.status === "signed" || result.status === "sent") && result.txs[0]) {
          const tx = result.txs[0];
          fixes.push({
            blocker: "allowance_missing",
            status: result.status,
            chainKey: allowanceBlocker.chainKey,
            token: allowanceBlocker.token,
            spender,
            amount: allowanceBlocker.needed,
            broadcast: result.broadcast,
            txHash: tx.txHash,
            nonce: tx.nonce ?? 0,
            reason: result.reason,
          });
          if (result.status === "signed") {
            signedAllowances.set(allowanceKey(allowanceBlocker.chainKey, allowanceBlocker.token, spender), BigInt(allowanceBlocker.needed));
          }
        } else {
          const baseReason = "reason" in result ? result.reason : "approval refused";
          const reason = !envConfig.allowHotApproval && baseReason.includes("approval is not cached") ? `${baseReason}. Set ALLOW_HOT_APPROVAL=true to allow exact-amount approvals` : baseReason;
          fixes.push({
            blocker: "allowance_missing",
            status: "refused",
            chainKey: allowanceBlocker.chainKey,
            token: allowanceBlocker.token,
            spender,
            amount: allowanceBlocker.needed,
            reason,
          });
        }
      } catch (error) {
        fixes.push({
          blocker: "allowance_missing",
          status: "refused",
          chainKey: allowanceBlocker.chainKey,
          token: allowanceBlocker.token,
          spender,
          amount: allowanceBlocker.needed,
          reason: redactError(error, secrets),
        });
      }
    }
  }

  const staleBlocker = initial.blockers.find((blocker) => blocker.type === "stale_quote");
  if (staleBlocker && !sourceChainDisabled) {
    if (request.operation === "swap" && !request.buyAsset && !deps.refreshQuote) {
      fixes.push({ blocker: "stale_quote", status: "skipped", operation: staleBlocker.operation, chainKey: staleBlocker.chainKey, reason: "a swap quote refresh needs buyAsset" });
    } else {
      try {
        const refreshed = await (deps.refreshQuote ? deps.refreshQuote(env, request) : defaultRefreshQuote(env, request, now));
        if (refreshed) {
          fixes.push({ blocker: "stale_quote", status: "fixed", operation: staleBlocker.operation, chainKey: staleBlocker.chainKey, ...refreshed });
          nextRequest = { ...nextRequest, quotedAtMs: refreshed.quotedAtMs };
        } else {
          fixes.push({ blocker: "stale_quote", status: "failed", operation: staleBlocker.operation, chainKey: staleBlocker.chainKey, reason: "no quote available" });
        }
      } catch (error) {
        fixes.push({ blocker: "stale_quote", status: "failed", operation: staleBlocker.operation, chainKey: staleBlocker.chainKey, reason: redactError(error, secrets) });
      }
    }
  }

  if (fixes.length === 0) return { ...initial, fixes: [] };

  let recheckReaders = deps.readers;
  if (signedAllowances.size > 0) {
    const baseAllowance = deps.readers?.allowance ?? rpcReaders(envConfig).allowance;
    recheckReaders = {
      ...deps.readers,
      async allowance(chainKey, token, owner, spender) {
        const onChain = await baseAllowance(chainKey, token, owner, spender);
        const signed = signedAllowances.get(allowanceKey(chainKey, token, spender));
        if (signed === undefined) return onChain;
        return onChain !== null && onChain > signed ? onChain : signed;
      },
    };
  }
  const rechecked = await readiness(env, nextRequest, recheckReaders);
  return { ...rechecked, fixes };
}

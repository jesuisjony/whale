import type pg from "pg";
import { z } from "zod";
import { addressKey, bridgeAsset, chainByKey, QUOTE_ASSETS } from "../chains.js";
import { bridgeAssets, hostedAmount, type BotCommand, type HostedCommand } from "../hosted-commands.js";
import { hostedBinanceArgs } from "../hosted-binance.js";
import { verifyTxRequestSchema } from "../verify-tx/types.js";
import { audit } from "./accounts.js";
import { lowerAgentLimits, type AgentContext } from "./agents.js";
import { cancelRequest, openRequests } from "./approvals.js";
import type { ExecutorClient } from "./executor-client.js";
import { dailyRefusal, perTxRefusal, planSend, thresholdReason, today } from "./mcp-sends.js";
import { HOSTED_TOOLS, hostedModes, paperSwapArgs } from "./mcp-tool-schemas.js";
import { effectiveLimits, WIDEN_IN_DASHBOARD, type WalletPolicy } from "./policy.js";
import { recipientDecision, remainingUsd } from "./send-ledger.js";
import { x402Quote, type Fetch402, type X402Payment, type X402Verdict } from "./x402.js";
import { bridgeDestinations, type WalletView } from "./wallets.js";

export { HOSTED_TOOLS } from "./mcp-tool-schemas.js";

const emptyArgs = z.strictObject({});
const cancelArgs = z.object({ approvalId: z.uuid() }).strict();
const setLimitsArgs = z.object({ maxTxUsd: z.number().finite().positive().max(1_000_000).nullable().optional(), dailyUsd: z.number().finite().positive().max(1_000_000).nullable().optional() }).strict();
const x402Args = z.object({ url: z.string().url().max(512) }).strict();
const swapArgs = z.object({ chain: z.string(), sellToken: z.string(), buyToken: z.string(), sellAmount: hostedAmount, slippageBps: z.number().int().optional(), idempotencyKey: z.string().optional() }).strict();
const transferArgs = z.object({ chain: z.string(), token: z.string(), to: z.string(), amount: hostedAmount, idempotencyKey: z.string() }).strict();
const bridgeArgs = z.object({ fromChain: z.string(), toChain: z.string(), ...bridgeAssets, to: z.string(), amount: hostedAmount, idempotencyKey: z.string() }).strict();
const chainArgs = z.object({ chain: z.string() }).strict();

export type ToolEnv = { pool: pg.Pool; agent: AgentContext; wallet: WalletView; delegated?: (accountId: string, walletId: string) => Promise<boolean>; executor: ExecutorClient | null; fetch402?: Fetch402 };
export type ToolOutcome = { ok: true; value: unknown } | { ok: false; error: string };

function family(chainKey: string): "evm" | "solana" | null {
  const kind = chainByKey(chainKey)?.chain.kind;
  return kind === "evm" || kind === "solana" ? kind : null;
}

function addressOf(wallet: WalletView, chainKey: string): string | null {
  const wanted = family(chainKey);
  return wallet.addresses.find((entry) => entry.family === wanted)?.address ?? null;
}

function sameAddress(chainKey: string, left: string, right: string): boolean {
  return addressKey(chainKey, left) === addressKey(chainKey, right);
}

function tokenAllowed(policy: WalletPolicy, chainKey: string, address: string): boolean {
  return policy.tokenAllowlist === null || policy.tokenAllowlist.some((entry) => entry.chain === chainKey && sameAddress(chainKey, entry.address, address));
}

function ownBridgeDestinations({ wallet, agent }: ToolEnv) {
  if (wallet.id !== agent.walletId || wallet.status !== "active" || agent.walletStatus !== "active") return [];
  const { chains, actions } = effectiveLimits(agent.limits, agent.policy);
  if (!actions.includes("bridge") || chains.length < 2) return [];
  return wallet.addresses.filter((entry) => chains.some((chain) => family(chain) === entry.family));
}

export function denyReason(agent: AgentContext, command: HostedCommand, addresses: WalletView["addresses"] = []): string | null {
  const limits = effectiveLimits(agent.limits, agent.policy);
  if (command.kind === "bridge") {
    if (!limits.chains.includes(command.fromChainKey)) return `${command.fromChainKey} is outside this agent's chains (${limits.chains.join(", ") || "none"})`;
    if (!limits.chains.includes(command.toChainKey)) return `${command.toChainKey} is outside this agent's chains (${limits.chains.join(", ") || "none"})`;
    if (command.fromChainKey === command.toChainKey) return "the source and destination chains are the same";
    if (!limits.actions.includes("bridge")) return "this agent may not bridge";
    const sell = bridgeAsset(QUOTE_ASSETS, command.fromChainKey, command.asset);
    const buy = bridgeAsset(QUOTE_ASSETS, command.toChainKey, command.toAsset ?? command.asset);
    if (!sell || !buy) return "one of the requested bridge assets is unavailable on its chain";
    if (!(tokenAllowed(agent.policy, command.fromChainKey, sell.address) && tokenAllowed(agent.policy, command.toChainKey, buy.address))) return "a token is outside the wallet's token list";
    const destinations = bridgeDestinations({ policy: agent.policy, status: agent.walletStatus, addresses });
    const listed = destinations.some((entry) => entry.family === family(command.toChainKey) && sameAddress(command.toChainKey, entry.address, command.to));
    if (!listed) return "the destination is not on the wallet's destination list. The owner adds destinations in the dashboard";
    return null;
  }
  if (!limits.chains.includes(command.chainKey)) return `${command.chainKey} is outside this agent's chains (${limits.chains.join(", ") || "none"})`;
  if ((command.kind === "swap" || command.kind === "paper_swap") && !limits.actions.includes("swap")) return "this agent may not swap";
  if (command.kind === "transfer" && !limits.actions.includes("transfer")) return "this agent may not transfer";
  if (command.kind === "quote" || command.kind === "swap" || command.kind === "paper_swap") {
    if (command.slippageBps > agent.policy.maxSlippageBps) return `slippage is above the wallet's ${agent.policy.maxSlippageBps} bps`;
    if (!tokenAllowed(agent.policy, command.chainKey, command.sellToken) || !tokenAllowed(agent.policy, command.chainKey, command.buyToken)) return "a token is outside the wallet's token list";
  }
  if (command.kind === "transfer") {
    if (!tokenAllowed(agent.policy, command.chainKey, command.token)) return "the token is outside the wallet's token list";
    const listed = agent.policy.destinations.some((entry) => entry.family === family(command.chainKey) && sameAddress(command.chainKey, entry.address, command.to));
    if (!listed) return "the destination is not on the wallet's destination list. The owner adds destinations in the dashboard";
  }
  return null;
}

async function paymentVerdict(pool: pg.Pool, agent: AgentContext, payment: X402Payment): Promise<X402Verdict> {
  const command: HostedCommand = { kind: "transfer", chainKey: payment.chainKey, token: payment.token, to: payment.to, amount: payment.amount, idempotencyKey: "x402-quote" };
  const refusals = [denyReason(agent, command), perTxRefusal(agent, payment.usd, "the payment is about"), await dailyRefusal(pool, agent, { usd: payment.usd, day: today() }, "the payment")];
  const reasons = refusals.filter((reason): reason is string => reason !== null);
  if (reasons.length > 0) return { verdict: "refused", reasons };
  const recipient = await recipientDecision(pool, agent, command);
  if (recipient.kind === "refused") return { verdict: "refused", reasons: [recipient.reason] };
  if (recipient.kind === "approval") return { verdict: "needs_approval", reasons: [recipient.reason] };
  const approval = thresholdReason(agent, payment.usd, "the payment is about");
  return approval ? { verdict: "needs_approval", reasons: [approval] } : { verdict: "fits", reasons: [] };
}

function paperCommand(args: unknown): HostedCommand | string {
  const parsed = paperSwapArgs.safeParse(args);
  if (!parsed.success) return "arguments do not match the paper swap schema";
  if ("chain" in parsed.data) {
    const { chain, ...swap } = parsed.data;
    return { kind: "paper_swap", chainKey: chain, ...swap };
  }
  const { sell, buy, ...swap } = parsed.data;
  if (sell.chainKey !== buy.chainKey) return "a paper swap requires a single chain";
  return {
    kind: "paper_swap", chainKey: sell.chainKey, sellToken: sell.address, buyToken: buy.address, ...swap,
    sellMetadata: { symbol: sell.symbol, decimals: sell.decimals },
    buyMetadata: { symbol: buy.symbol, decimals: buy.decimals },
  };
}

export function commandFor(name: string, args: unknown, wallet: WalletView, agent: AgentContext): HostedCommand | string {
  const slippage = (value: number | undefined) => value ?? Math.min(50, agent.policy.maxSlippageBps);
  let execution: { mode?: "live" } = {};
  if (typeof args === "object" && args !== null && "broadcast" in args) return "hosted broadcast is unsupported";
  if (typeof args === "object" && args !== null && "mode" in args) {
    if (name === "swap" && args.mode === "paper") return paperCommand(args);
    if (name !== "swap" && name !== "transfer" && name !== "bridge") return "unsupported hosted mode";
    if (args.mode === "live") execution = { mode: "live" };
    else if (args.mode !== "dry_run") return "unsupported hosted mode";
    const { mode, ...preview } = args;
    args = preview;
  }
  if (name === "quote" || name === "swap") {
    const parsed = swapArgs.safeParse(args);
    if (!parsed.success) return "arguments do not match the tool schema";
    const { chain: chainKey, sellToken, buyToken, sellAmount } = parsed.data;
    const base = { chainKey, sellToken, buyToken, sellAmount, slippageBps: slippage(parsed.data.slippageBps), taker: addressOf(wallet, chainKey) };
    if (name === "quote") return { kind: "quote", ...base };
    if (!parsed.data.idempotencyKey) return "swap needs an idempotencyKey";
    return { kind: "swap", ...execution, ...base, idempotencyKey: parsed.data.idempotencyKey };
  }
  if (name === "transfer") {
    const parsed = transferArgs.safeParse(args);
    if (!parsed.success) return "arguments do not match the tool schema";
    return { kind: "transfer", ...execution, chainKey: parsed.data.chain, token: parsed.data.token, to: parsed.data.to, amount: parsed.data.amount, idempotencyKey: parsed.data.idempotencyKey };
  }
  if (name === "bridge") {
    const parsed = bridgeArgs.safeParse(args);
    if (!parsed.success) return "arguments do not match the tool schema";
    const { fromChain, toChain, ...request } = parsed.data;
    const sender = addressOf(wallet, fromChain);
    if (!sender && effectiveLimits(agent.limits, agent.policy).chains.includes(fromChain)) {
      return "this wallet has no address on that chain yet. Finish wallet setup in the dashboard";
    }
    return { kind: "bridge", ...execution, fromChainKey: fromChain, toChainKey: toChain, ...request, sender: sender ?? "" };
  }
  const parsed = chainArgs.safeParse(args);
  if (!parsed.success) return "arguments do not match the tool schema";
  const address = addressOf(wallet, parsed.data.chain);
  if (!address) return "this wallet has no address on that chain yet. Finish wallet setup in the dashboard";
  return { kind: "balance", chainKey: parsed.data.chain, address };
}

async function liveEnabled({ agent, wallet, executor, delegated }: ToolEnv): Promise<boolean> {
  if (!agent.live || agent.walletStatus !== "active" || !wallet.live || wallet.status !== "active" || wallet.level !== "enclave" || wallet.id !== agent.walletId) return false;
  if (!(await executor?.live?.(wallet.id).catch(() => false))) return false;
  return (await delegated?.(agent.accountId, wallet.id).catch(() => false)) === true;
}

async function walletStatus(env: ToolEnv): Promise<unknown> {
  const { wallet, agent } = env;
  const limits = effectiveLimits(agent.limits, agent.policy);
  const live = await liveEnabled(env);
  const supportedModes: Record<keyof typeof hostedModes, readonly string[]> = { ...hostedModes };
  for (const action of ["swap", "transfer", "bridge"] as const) {
    if (live && limits.actions.includes(action) && limits.chains.length >= (action === "bridge" ? 2 : 1)) supportedModes[action] = [...hostedModes[action], "live"];
  }
  return {
    wallet: { id: wallet.id, label: wallet.label, level: wallet.level, status: wallet.status, addresses: wallet.addresses },
    mode: "dry_run",
    live,
    supportedModes,
    limits,
    remainingTodayUsd: await remainingUsd(env.pool, agent, today()),
    approvalAboveUsd: agent.policy.approvalAboveUsd,
    maxSlippageBps: agent.policy.maxSlippageBps,
    destinations: agent.policy.destinations,
    ownBridgeDestinations: ownBridgeDestinations(env),
  };
}

function botCommand(env: ToolEnv, name: BotCommand["kind"], args: unknown): BotCommand | string {
  const { agent, wallet } = env;
  const { chains, actions } = effectiveLimits(agent.limits, agent.policy);
  const invalid = "arguments do not match the tool schema";
  if (wallet.id !== agent.walletId) return "this agent cannot access that wallet";
  if (!chains.length || !actions.length) return "no chain or action remains inside the wallet policy";
  if (name === "verify_tx") {
    const parsed = verifyTxRequestSchema.safeParse(args);
    if (!parsed.success) return invalid;
    const { chainKey, address } = parsed.data;
    if (!chains.includes(chainKey)) return "chain is outside this agent's chains";
    const own = addressOf(wallet, chainKey);
    if (!own || (address && !sameAddress(chainKey, own, address))) return "this address does not belong to the agent's wallet";
    return { kind: name, input: { ...parsed.data, address: own } };
  }
  if (name === "binance_perp") {
    if (!actions.includes(name)) return "this agent may not use Binance Futures";
    const parsed = hostedBinanceArgs.safeParse(args);
    return parsed.success ? { kind: name, input: parsed.data } : invalid;
  }
  if (!emptyArgs.safeParse(args).success) return invalid;
  if (name === "perp_positions") {
    if (!chains.includes("hyperevm")) return "hyperevm is outside this agent's chains";
    return { kind: name, address: addressOf(wallet, "hyperevm") };
  }
  const accounts = [...new Set(chains)].map((chainKey) => {
    const address = addressOf(wallet, chainKey);
    const tokens = agent.policy.tokenAllowlist?.filter((entry) => entry.chain === chainKey).map((entry) => entry.address);
    return { chainKey, address, ...(tokens?.length ? { tokens } : {}) };
  });
  return { kind: "portfolio", accounts };
}

export async function callHostedTool(env: ToolEnv, name: string, args: unknown): Promise<ToolOutcome> {
  const { agent } = env;
  if (name === "verify_tx" || name === "portfolio" || name === "perp_positions" || name === "binance_perp") {
    const command = botCommand(env, name, args);
    const scope = { accountId: agent.accountId, walletId: agent.walletId, agentId: agent.agentId };
    const action = typeof command === "string" ? "mcp.denied" : "mcp.called";
    await audit(env.pool, { ...scope, actor: "agent", action, detail: { tool: name } });
    if (typeof command === "string") return { ok: false, error: command };
    if (!env.executor) return { ok: true, value: { kind: name, ...(command.kind === "binance_perp" ? { action: command.input.action, broadcast: false } : {}), status: "skipped", reason: "hosted executor is not configured" } };
    return { ok: true, value: await env.executor.run({ ...scope, command }) };
  }
  if (name === "wallet_status") return { ok: true, value: await walletStatus(env) };
  if (name === "deposit_address") {
    const parsed = chainArgs.safeParse(args);
    if (!parsed.success) return { ok: false, error: "arguments do not match the tool schema" };
    const address = addressOf(env.wallet, parsed.data.chain);
    return address ? { ok: true, value: { chain: parsed.data.chain, address } } : { ok: false, error: "this wallet has no address on that chain yet. Finish wallet setup in the dashboard" };
  }
  if (name === "pending_requests") return { ok: true, value: { requests: await openRequests(env.pool, agent) } };
  if (name === "cancel_request") {
    const parsed = cancelArgs.safeParse(args);
    if (!parsed.success) return { ok: false, error: "arguments do not match the tool schema" };
    const cancelled = await cancelRequest(env.pool, agent, parsed.data.approvalId);
    return cancelled === true ? { ok: true, value: { approvalId: parsed.data.approvalId, status: "denied" } } : { ok: false, error: cancelled };
  }
  if (name === "set_limits") {
    const parsed = setLimitsArgs.safeParse(args);
    if (!parsed.success) return { ok: false, error: "arguments do not match the tool schema" };
    if (parsed.data.maxTxUsd === null || parsed.data.dailyUsd === null) {
      return { ok: false, error: `clearing a limit is not allowed here. ${WIDEN_IN_DASHBOARD}` };
    }
    const updated = await lowerAgentLimits(env.pool, agent, {
      ...(parsed.data.maxTxUsd !== undefined ? { maxTxUsd: parsed.data.maxTxUsd } : {}),
      ...(parsed.data.dailyUsd !== undefined ? { dailyUsd: parsed.data.dailyUsd } : {}),
    });
    if (!updated.ok) return updated;
    const remainingTodayUsd = await remainingUsd(env.pool, { ...agent, limits: updated.limits, policy: updated.policy }, today());
    return { ok: true, value: { limits: updated.limits, remainingTodayUsd, changed: updated.changed } };
  }
  if (name === "x402_quote") {
    const parsed = x402Args.safeParse(args);
    if (!parsed.success) return { ok: false, error: "arguments do not match the tool schema" };
    return { ok: true, value: await x402Quote(parsed.data.url, (payment) => paymentVerdict(env.pool, agent, payment), env.fetch402) };
  }
  if (name === "network_costs") {
    if (!env.executor) return { ok: false, error: "network costs are not configured on this deployment" };
    const chainKeys = effectiveLimits(agent.limits, agent.policy).chains;
    if (chainKeys.length === 0) return { ok: false, error: "this agent has no chain left inside the wallet policy" };
    const reply = (await env.executor.run({ accountId: agent.accountId, walletId: agent.walletId, agentId: agent.agentId, command: { kind: "costs", chainKeys } })) as { networks?: { chainKey: string }[] };
    return { ok: true, value: { ...reply, cheapest: reply.networks?.[0]?.chainKey ?? null } };
  }
  if (!HOSTED_TOOLS.some((tool) => tool.name === name)) return { ok: false, error: `unknown tool ${name}. This operation is unsupported on hosted Whale` };
  const command = commandFor(name, args, env.wallet, agent);
  if (typeof command === "string") return { ok: false, error: command };
  const chains = command.kind === "bridge" ? [command.fromChainKey, command.toChainKey] : [command.chainKey];
  const unknown = chains.find((chain) => !chainByKey(chain));
  const denied = unknown !== undefined ? `unknown chain ${unknown}` : denyReason(agent, command, command.kind === "bridge" ? ownBridgeDestinations(env) : []);
  const scope = { accountId: agent.accountId, walletId: agent.walletId, agentId: agent.agentId, actor: "agent" as const };
  if (denied) {
    await audit(env.pool, { ...scope, action: "mcp.denied", detail: { tool: name, reason: denied } });
    return { ok: false, error: denied };
  }
  if ("mode" in command && command.mode === "live" && !(await liveEnabled(env))) {
    return { ok: false, error: "live mode is unsupported because the wallet, delegation or executor is disabled or unavailable" };
  }
  if (!env.executor) return { ok: false, error: "quotes are not configured on this deployment" };
  if (command.kind === "swap" || command.kind === "transfer" || command.kind === "bridge") {
    const taker = command.kind === "bridge" ? command.sender : addressOf(env.wallet, command.chainKey);
    if (command.mode === "live" && !taker) return { ok: false, error: "live sends require an address on this chain" };
    return planSend(env.pool, env.executor, agent, name, command, taker);
  }
  return { ok: true, value: await env.executor.run({ accountId: agent.accountId, walletId: agent.walletId, agentId: agent.agentId, command }) };
}

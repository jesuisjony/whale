import type pg from "pg";
import { z } from "zod";
import { addressKey, chainByKey, QUOTE_ASSETS } from "../chains.js";
import { hostedAmount, type HostedCommand } from "../hosted-commands.js";
import { audit } from "./accounts.js";
import { lowerAgentLimits, type AgentContext } from "./agents.js";
import { cancelRequest, openRequests } from "./approvals.js";
import type { ExecutorClient } from "./executor-client.js";
import { dailyRefusal, perTxRefusal, planSend, thresholdReason, today } from "./mcp-sends.js";
import { effectiveLimits, WIDEN_IN_DASHBOARD, type WalletPolicy } from "./policy.js";
import { remainingUsd } from "./send-ledger.js";
import { x402Quote, type Fetch402, type X402Payment, type X402Verdict } from "./x402.js";
import type { WalletView } from "./wallets.js";

const amount = { type: "string", description: "Positive integer in the token's smallest unit (wei, lamports, 6-decimal USDC units)." };
const token = { type: "string", description: "Token address. EVM: 0x address. Solana: mint address." };
const chain = { type: "string", description: "Chain key, for example base, arbitrum, solana." };
const key = { type: "string", description: "Your unique id for this operation, 8 to 128 characters. Reusing it never repeats an operation." };

export const HOSTED_TOOLS = [
  { name: "wallet_status", description: "Show this agent's wallet, its addresses, the limits that apply now, the USD left under the daily caps for the current UTC day, and whether sends are live. Moves no money.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "deposit_address", description: "Return the wallet address to fund on a chain. Moves no money.", inputSchema: { type: "object", properties: { chain }, required: ["chain"], additionalProperties: false } },
  { name: "balance", description: "Read the wallet's balance on a chain. On Solana this includes SPL tokens. Moves no money.", inputSchema: { type: "object", properties: { chain }, required: ["chain"], additionalProperties: false } },
  { name: "quote", description: "Quote a same-chain swap from the wallet. Moves no money.", inputSchema: { type: "object", properties: { chain, sellToken: token, buyToken: token, sellAmount: amount, slippageBps: { type: "integer", minimum: 1, maximum: 1000 } }, required: ["chain", "sellToken", "buyToken", "sellAmount"], additionalProperties: false } },
  { name: "swap", description: "Plan a swap and return the route it would take. Checks this agent's chains, actions, and per-transaction and daily USD caps, the wallet's daily USD cap, and the wallet's slippage and token list. Whale prices what it sells itself, from its own quote into the chain's dollar stablecoin, and refuses a swap it cannot price. Only above an approval threshold the owner set does it return approval_required: call again later with the same idempotencyKey. Hosted sends are dry-run: nothing is signed.", inputSchema: { type: "object", properties: { chain, sellToken: token, buyToken: token, sellAmount: amount, slippageBps: { type: "integer", minimum: 1, maximum: 1000 }, idempotencyKey: key }, required: ["chain", "sellToken", "buyToken", "sellAmount", "idempotencyKey"], additionalProperties: false } },
  { name: "transfer", description: "Plan a transfer to an address on the wallet's destination list. Checks this agent's chains and actions, its per-transaction and daily USD caps, the wallet's daily USD cap, and the wallet's token list. Whale prices the amount itself, from its own quote into the chain's dollar stablecoin for any token other than a stablecoin, and refuses a transfer it cannot price. Only above an approval threshold the owner set does it return approval_required: call again later with the same idempotencyKey. Hosted sends are dry-run: nothing is signed.", inputSchema: { type: "object", properties: { chain, token, to: { type: "string", description: "A destination the wallet owner listed in the dashboard." }, amount, idempotencyKey: key }, required: ["chain", "token", "to", "amount", "idempotencyKey"], additionalProperties: false } },
  { name: "bridge", description: "Plan a USDC or USDT bridge between two enabled chains to an address on the wallet's destination list, with LI.FI, Across, and Relay quotes ranked by fee. Checks this agent's chains and actions, its per-transaction and daily USD caps, the wallet's daily USD cap, and the wallet's token list. Only above an approval threshold the owner set does it return approval_required: call again later with the same idempotencyKey. Hosted sends are dry-run: broadcast is always false and nothing is signed.", inputSchema: { type: "object", properties: { fromChain: chain, toChain: chain, asset: { type: "string", enum: ["USDC", "USDT"], description: "Stablecoin symbol to bridge: USDC or USDT." }, to: { type: "string", description: "A destination the wallet owner listed in the dashboard." }, amount, idempotencyKey: key }, required: ["fromChain", "toChain", "asset", "to", "amount", "idempotencyKey"], additionalProperties: false } },
  { name: "network_costs", description: "Estimate what a swap and a transfer cost right now on each chain this agent may use, cheapest first. Moves no money.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "x402_quote", description: "Read an x402 paid resource's payment challenge and mark each option fits, needs_approval, or refused by the hosted transfer tool's checks for the same payment plus the agent's and the wallet's USD caps. Pays nothing.", inputSchema: { type: "object", properties: { url: { type: "string", description: "The https URL that answers 402 Payment Required." } }, required: ["url"], additionalProperties: false } },
  { name: "pending_requests", description: "List this agent's approval requests that are still open: waiting for the owner, or approved and not yet sent. A request expires an hour after it is made. Moves no money.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "cancel_request", description: "Cancel one of this agent's open approval requests. The owner sees it as denied. A retry with its idempotencyKey is refused, so use a new idempotencyKey for a new send. Moves no money.", inputSchema: { type: "object", properties: { approvalId: { type: "string", description: "The approvalId from approval_required or pending_requests." } }, required: ["approvalId"], additionalProperties: false } },
  { name: "set_limits", description: "Lower this agent's per-transaction (maxTxUsd) and/or daily (dailyUsd) USD caps. Can only lower or keep limits; raising or clearing limits must be done in the Whale dashboard, where widening needs a passkey and a 24-hour wait. Writes an audit event on change. Moves no money.", inputSchema: { type: "object", properties: { maxTxUsd: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000, description: "New per-transaction USD cap, at most the current cap." }, dailyUsd: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000, description: "New daily USD cap, at most the current cap and at least maxTxUsd." } }, additionalProperties: false } },
] as const;

const cancelArgs = z.object({ approvalId: z.uuid() }).strict();
const setLimitsArgs = z.object({ maxTxUsd: z.number().finite().positive().max(1_000_000).nullable().optional(), dailyUsd: z.number().finite().positive().max(1_000_000).nullable().optional() }).strict();
const x402Args = z.object({ url: z.string().url().max(512) }).strict();
const swapArgs = z.object({ chain: z.string(), sellToken: z.string(), buyToken: z.string(), sellAmount: hostedAmount, slippageBps: z.number().int().optional(), idempotencyKey: z.string().optional() }).strict();
const transferArgs = z.object({ chain: z.string(), token: z.string(), to: z.string(), amount: hostedAmount, idempotencyKey: z.string() }).strict();
const bridgeArgs = z.object({ fromChain: z.string(), toChain: z.string(), asset: z.enum(["USDC", "USDT"]), to: z.string(), amount: hostedAmount, idempotencyKey: z.string() }).strict();
const chainArgs = z.object({ chain: z.string() }).strict();

export type ToolEnv = { pool: pg.Pool; agent: AgentContext; wallet: WalletView; executor: ExecutorClient | null; fetch402?: Fetch402 };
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

// The gateway refuses what the agent may not do before anything reaches the executor. The executor and the
// signer check again on a live send; this check is what gives the agent a clear reason.
export function denyReason(agent: AgentContext, command: HostedCommand): string | null {
  const limits = effectiveLimits(agent.limits, agent.policy);
  if (command.kind === "bridge") {
    if (!limits.chains.includes(command.fromChainKey)) return `${command.fromChainKey} is outside this agent's chains (${limits.chains.join(", ") || "none"})`;
    if (!limits.chains.includes(command.toChainKey)) return `${command.toChainKey} is outside this agent's chains (${limits.chains.join(", ") || "none"})`;
    if (command.fromChainKey === command.toChainKey) return "the source and destination chains are the same";
    if (!limits.actions.includes("bridge")) return "this agent may not bridge";
    const sell = QUOTE_ASSETS[command.fromChainKey]?.find((entry) => entry.symbol === command.asset);
    const buy = QUOTE_ASSETS[command.toChainKey]?.find((entry) => entry.symbol === command.asset);
    if (!sell || !buy) return `${command.asset} is not a bridge asset on both ${command.fromChainKey} and ${command.toChainKey}`;
    if (!(tokenAllowed(agent.policy, command.fromChainKey, sell.address) && tokenAllowed(agent.policy, command.toChainKey, buy.address))) return "a token is outside the wallet's token list";
    const listed = agent.policy.destinations.some((entry) => entry.family === family(command.toChainKey) && sameAddress(command.toChainKey, entry.address, command.to));
    if (!listed) return "the destination is not on the wallet's destination list. The owner adds destinations in the dashboard";
    return null;
  }
  if (!limits.chains.includes(command.chainKey)) return `${command.chainKey} is outside this agent's chains (${limits.chains.join(", ") || "none"})`;
  if (command.kind === "swap" && !limits.actions.includes("swap")) return "this agent may not swap";
  if (command.kind === "transfer" && !limits.actions.includes("transfer")) return "this agent may not transfer";
  if ((command.kind === "quote" || command.kind === "swap") && command.slippageBps > agent.policy.maxSlippageBps) return `slippage is above the wallet's ${agent.policy.maxSlippageBps} bps`;
  if ((command.kind === "quote" || command.kind === "swap") && !(tokenAllowed(agent.policy, command.chainKey, command.sellToken) && tokenAllowed(agent.policy, command.chainKey, command.buyToken))) return "a token is outside the wallet's token list";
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
  const approval = thresholdReason(agent, payment.usd, "the payment is about");
  return approval ? { verdict: "needs_approval", reasons: [approval] } : { verdict: "fits", reasons: [] };
}

export function commandFor(name: string, args: unknown, wallet: WalletView, agent: AgentContext): HostedCommand | string {
  const slippage = (value: number | undefined) => value ?? Math.min(50, agent.policy.maxSlippageBps);
  if (name === "quote" || name === "swap") {
    const parsed = swapArgs.safeParse(args);
    if (!parsed.success) return "arguments do not match the tool schema";
    const { chain: chainKey, sellToken, buyToken, sellAmount } = parsed.data;
    const base = { chainKey, sellToken, buyToken, sellAmount, slippageBps: slippage(parsed.data.slippageBps), taker: addressOf(wallet, chainKey) };
    if (name === "quote") return { kind: "quote", ...base };
    if (!parsed.data.idempotencyKey) return "swap needs an idempotencyKey";
    return { kind: "swap", ...base, idempotencyKey: parsed.data.idempotencyKey };
  }
  if (name === "transfer") {
    const parsed = transferArgs.safeParse(args);
    if (!parsed.success) return "arguments do not match the tool schema";
    return { kind: "transfer", chainKey: parsed.data.chain, token: parsed.data.token, to: parsed.data.to, amount: parsed.data.amount, idempotencyKey: parsed.data.idempotencyKey };
  }
  if (name === "bridge") {
    const parsed = bridgeArgs.safeParse(args);
    if (!parsed.success) return "arguments do not match the tool schema";
    const { fromChain, toChain, asset, to, amount: value, idempotencyKey } = parsed.data;
    const sender = addressOf(wallet, fromChain);
    if (!sender && effectiveLimits(agent.limits, agent.policy).chains.includes(fromChain)) {
      return "this wallet has no address on that chain yet. Finish wallet setup in the dashboard";
    }
    return { kind: "bridge", fromChainKey: fromChain, toChainKey: toChain, asset, to, amount: value, sender: sender ?? "", idempotencyKey };
  }
  const parsed = chainArgs.safeParse(args);
  if (!parsed.success) return "arguments do not match the tool schema";
  const address = addressOf(wallet, parsed.data.chain);
  if (!address) return "this wallet has no address on that chain yet. Finish wallet setup in the dashboard";
  return { kind: "balance", chainKey: parsed.data.chain, address };
}

async function walletStatus(env: ToolEnv): Promise<unknown> {
  const { wallet, agent } = env;
  return {
    wallet: { id: wallet.id, label: wallet.label, level: wallet.level, status: wallet.status, addresses: wallet.addresses },
    mode: "dry_run",
    limits: effectiveLimits(agent.limits, agent.policy),
    remainingTodayUsd: await remainingUsd(env.pool, agent, today()),
    approvalAboveUsd: agent.policy.approvalAboveUsd,
    maxSlippageBps: agent.policy.maxSlippageBps,
    destinations: agent.policy.destinations.map((entry) => ({ family: entry.family, address: entry.address, label: entry.label })),
  };
}

export async function callHostedTool(env: ToolEnv, name: string, args: unknown): Promise<ToolOutcome> {
  const { agent } = env;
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
  if (!HOSTED_TOOLS.some((tool) => tool.name === name)) return { ok: false, error: `unknown tool ${name}` };
  const command = commandFor(name, args, env.wallet, agent);
  if (typeof command === "string") return { ok: false, error: command };
  const denied =
    command.kind === "bridge"
      ? !chainByKey(command.fromChainKey)
        ? `unknown chain ${command.fromChainKey}`
        : !chainByKey(command.toChainKey)
          ? `unknown chain ${command.toChainKey}`
          : denyReason(agent, command)
      : chainByKey(command.chainKey)
        ? denyReason(agent, command)
        : `unknown chain ${command.chainKey}`;
  const scope = { accountId: agent.accountId, walletId: agent.walletId, agentId: agent.agentId, actor: "agent" as const };
  if (denied) {
    await audit(env.pool, { ...scope, action: "mcp.denied", detail: { tool: name, reason: denied } });
    return { ok: false, error: denied };
  }
  if (!env.executor) return { ok: false, error: "quotes are not configured on this deployment" };
  if (command.kind === "swap" || command.kind === "transfer" || command.kind === "bridge") {
    const taker = command.kind === "bridge" ? command.sender : addressOf(env.wallet, command.chainKey);
    return planSend(env.pool, env.executor, agent, name, command, taker);
  }
  return { ok: true, value: await env.executor.run({ accountId: agent.accountId, walletId: agent.walletId, agentId: agent.agentId, command }) };
}

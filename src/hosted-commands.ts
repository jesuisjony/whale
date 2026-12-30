import { z } from "zod";
import { hostedBinanceArgs } from "./hosted-binance.js";
import { verifyTxRequestSchema } from "./verify-tx/types.js";
import { chainByKey } from "./chains.js";
import type { Asset, WalletCommand } from "./commands.js";

export const hostedAmount = z.string().regex(/^[1-9]\d{0,77}$/, "an amount is a positive integer in the token's smallest unit");
const address = z.string().min(32).max(64);
const chainKey = z.string().min(1).max(32).refine((key) => chainByKey(key) !== undefined, "unknown chain");
const idempotencyKey = z.string().min(8).max(128).regex(/^[A-Za-z0-9:_-]+$/);
const slippageBps = z.number().int().min(1).max(1_000);
const instant = z.iso.datetime();

export const HOSTED_SEND_GRACE_MS = 60_000;

const metadata = z.object({ symbol: z.string().min(1).max(64), decimals: z.number().int().min(0).max(255).nullable() }).strict();
export const paperAsset = metadata.extend({ chainKey, address, chain: z.object({}).optional() });
export const paperFields = { mode: z.literal("paper"), sellAmount: hostedAmount, slippageBps, idempotencyKey, notionalUsd: z.number().positive().optional() };

const swapSchema = z.object({ kind: z.literal("swap"), chainKey, sellToken: address, buyToken: address, sellAmount: hostedAmount, slippageBps, taker: address.nullable(), idempotencyKey }).strict();
const transferSchema = z.object({ kind: z.literal("transfer"), chainKey, token: address, to: address, amount: hostedAmount, idempotencyKey }).strict();
export const bridgeAssets = { asset: z.enum(["USDC", "USDT", "ETH"]), toAsset: z.enum(["USDC", "USDT", "ETH", "POL", "BNB", "MON", "SOL"]).optional() };
const bridgeSchema = z.object({ kind: z.literal("bridge"), fromChainKey: chainKey, toChainKey: chainKey, ...bridgeAssets, to: address, amount: hostedAmount, sender: address, idempotencyKey }).strict();

export const hostedCommandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("quote"), chainKey, sellToken: address, buyToken: address, sellAmount: hostedAmount, slippageBps, taker: address.nullable(), purpose: z.literal("price").optional() }).strict(),
  z.object({ kind: z.literal("paper_swap"), chainKey, sellToken: address, buyToken: address, sellMetadata: metadata.optional(), buyMetadata: metadata.optional(), ...paperFields }).strict(),
  swapSchema,
  transferSchema,
  bridgeSchema,
  z.object({ kind: z.literal("balance"), chainKey, address }).strict(),
]);
const liveMode = { mode: z.literal("live") };
const liveSendSchema = z.discriminatedUnion("kind", [swapSchema.extend(liveMode), transferSchema.extend(liveMode), bridgeSchema.extend(liveMode)]);
type Preview = z.infer<typeof hostedCommandSchema>;
type PreviewSend = Extract<Preview, { kind: "swap" | "transfer" | "bridge" }>;
export type HostedCommand = Exclude<Preview, PreviewSend> | (PreviewSend & { mode?: "live" });
export type Send = Extract<HostedCommand, { kind: "swap" | "transfer" | "bridge" }>;

export const costsCommandSchema = z.object({ kind: z.literal("costs"), chainKeys: z.array(chainKey).min(1).max(16) }).strict();
export type CostsCommand = z.infer<typeof costsCommandSchema>;

const hostedReadSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("verify_tx"), input: verifyTxRequestSchema.refine((input) => input.address !== null) }),
  z.strictObject({ kind: z.literal("portfolio"), accounts: z.array(z.strictObject({ chainKey, address: address.nullable(), tokens: z.array(address).max(500).optional() })).min(1).max(32) }),
  z.strictObject({ kind: z.literal("perp_positions"), address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).nullable() }),
]);
export type HostedRead = z.infer<typeof hostedReadSchema>;

const binanceCommandSchema = z.strictObject({ kind: z.literal("binance_perp"), input: hostedBinanceArgs });
export type BotCommand = HostedRead | z.infer<typeof binanceCommandSchema>;

const bridgeRoute = z.strictObject({ sender: address, destination: address });

export const hostedRequestSchema = z
  .object({ accountId: z.uuid(), walletId: z.uuid(), agentId: z.uuid(), command: z.union([hostedCommandSchema, liveSendSchema, costsCommandSchema, hostedReadSchema, binanceCommandSchema]), issuedAt: instant.optional(), delegatePublicKey: z.string().min(1).optional(), bridgeRoute: bridgeRoute.optional() })
  .strict();
export type HostedRequest = z.infer<typeof hostedRequestSchema>;

export const hostedReportRequestSchema = z.object({ accountId: z.uuid(), walletId: z.uuid(), agentId: z.uuid(), idempotencyKey, issuedBefore: instant }).strict();
export type HostedReportRequest = z.infer<typeof hostedReportRequestSchema>;

export const hostedReportSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("not_started") }),
  z.object({ state: z.literal("in_progress") }),
  z.object({ state: z.literal("executed"), value: z.unknown() }),
]);
export type HostedReport = z.infer<typeof hostedReportSchema>;

function asset(key: string, tokenAddress: string): Asset {
  const spec = chainByKey(key);
  if (!spec) throw new Error(`unknown chain ${key}`);
  return { chain: spec.chain, chainKey: key, address: tokenAddress, symbol: "?", decimals: null };
}

export function walletCommandOf(command: HostedCommand): WalletCommand {
  if (command.kind === "paper_swap") {
    const { chainKey, sellToken, buyToken, sellMetadata, buyMetadata, idempotencyKey, sellAmount, slippageBps, notionalUsd } = command;
    return {
      kind: "swap", mode: "paper", idempotencyKey, sellAmount, slippageBps, notionalUsd,
      sell: { ...asset(chainKey, sellToken), ...sellMetadata },
      buy: { ...asset(chainKey, buyToken), ...buyMetadata },
    };
  }
  if (command.kind === "quote" || command.kind === "swap") {
    const quote = { kind: "quote" as const, sell: asset(command.chainKey, command.sellToken), buy: asset(command.chainKey, command.buyToken), sellAmount: command.sellAmount, taker: command.taker, slippageBps: command.slippageBps };
    return command.kind === "quote" && command.purpose ? { ...quote, purpose: command.purpose } : quote;
  }
  if (command.kind === "transfer") {
    return { kind: "transfer", idempotencyKey: command.idempotencyKey, asset: asset(command.chainKey, command.token), to: command.to, amount: command.amount, mode: "dry_run" };
  }
  if (command.kind === "bridge") {
    return { kind: "bridge", fromChainKey: command.fromChainKey, destination: { chainKey: command.toChainKey, address: command.to }, asset: command.asset, ...(command.toAsset ? { toAsset: command.toAsset } : {}), amount: command.amount };
  }
  return { kind: "balance", chainKey: command.chainKey, address: command.address };
}

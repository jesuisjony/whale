import { formatUnits } from "viem";
import { z } from "zod";
import { CAP_RULES, type CapView } from "./caps.js";
import { chainByKey } from "./chains.js";
import { SMALLEST_UNIT, knownChain, parseRequest } from "./schemas.js";

export const OPERATIONS = ["swap", "transfer", "bridge"] as const;
export type Operation = (typeof OPERATIONS)[number];

const assetInputSchema = z.strictObject({
  address: z.string().min(1).max(100),
  symbol: z.string().min(1).max(32),
  decimals: z.number().int().min(0).max(18).nullable().default(null),
});

export const readinessRequestSchema = z
  .strictObject({
    operation: z.enum(OPERATIONS),
    chainKey: knownChain,
    asset: assetInputSchema,
    amount: z.string().regex(SMALLEST_UNIT, "must be a positive whole number in the asset's smallest unit"),
    to: z.string().min(1).max(100).optional(),
    toChainKey: knownChain.optional(),
    toAsset: z.string().min(1).max(16).optional(),
    router: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be an EVM address").optional(),
    quotedAtMs: z.number().int().nonnegative().optional(),
    buyAsset: assetInputSchema.optional(),
    slippageBps: z.number().int().min(0).max(10_000).optional(),
    fix: z.boolean().default(false),
  })
  .superRefine((request, ctx) => {
    const needsTo = request.operation !== "swap";
    if (needsTo !== (request.to !== undefined)) ctx.addIssue({ code: "custom", path: ["to"], message: needsTo ? `a ${request.operation} needs to` : "a swap takes no to" });
    const bridge = request.operation === "bridge";
    if (bridge !== (request.toChainKey !== undefined)) ctx.addIssue({ code: "custom", path: ["toChainKey"], message: bridge ? "a bridge needs toChainKey" : `a ${request.operation} takes no toChainKey` });
    if (!bridge && request.toAsset !== undefined) ctx.addIssue({ code: "custom", path: ["toAsset"], message: "only a bridge takes toAsset" });
    if (bridge && request.toChainKey?.key === request.chainKey.key) ctx.addIssue({ code: "custom", path: ["toChainKey"], message: "a bridge needs two different chains" });
    if (request.operation === "transfer" && request.router !== undefined) ctx.addIssue({ code: "custom", path: ["router"], message: "a transfer takes no router" });
    if (request.operation === "transfer" && request.quotedAtMs !== undefined) ctx.addIssue({ code: "custom", path: ["quotedAtMs"], message: "a transfer takes no quotedAtMs" });
    if (request.operation !== "swap" && request.buyAsset !== undefined) ctx.addIssue({ code: "custom", path: ["buyAsset"], message: `a ${request.operation} takes no buyAsset` });
    if (request.operation !== "swap" && request.slippageBps !== undefined) ctx.addIssue({ code: "custom", path: ["slippageBps"], message: `a ${request.operation} takes no slippageBps` });
  })
  .transform(({ chainKey, toChainKey, to, amount, router, quotedAtMs, buyAsset, slippageBps, fix, ...rest }) => ({
    ...rest,
    chain: chainKey,
    toChain: toChainKey ?? null,
    to: to ?? null,
    amount: BigInt(amount),
    router: router ?? null,
    quotedAtMs: quotedAtMs ?? null,
    buyAsset: buyAsset ?? null,
    slippageBps: slippageBps ?? 50,
    fix,
  }));

export type ReadinessRequest = z.output<typeof readinessRequestSchema>;

export function parseReadiness(raw: unknown): ReadinessRequest {
  return parseRequest(readinessRequestSchema, raw);
}

export const SIGNER_UNREADABLE = "WHALE_SIGNER_KEYSTORE is set, but the keystore, its token, or the whale-signer settings cannot be read";

export type CapName = "perTx" | "daily" | "bridgePerTx" | "bridgeDaily";
export type CapLayer = Exclude<CapView["source"], "unset">;
export type CapLimit = { cap: CapName; chainKey: string | null; limitUsd: number; spentUsd: number; layer: CapLayer };

type Shortfall = { chainKey: string; wallet: string; symbol: string; decimals: number; balance: string; needed: string };

export type Blocker =
  | { type: "no_signer" }
  | { type: "signer_unreachable"; reason: typeof SIGNER_UNREADABLE }
  | ({ type: "insufficient_funds" } & Shortfall)
  | ({ type: "insufficient_gas" } & Shortfall)
  | { type: "cap_exceeded"; cap: CapName; chainKey: string | null; layer: CapLayer; limitUsd: number; usd: number; headroomUsd: number }
  | { type: "destination_not_allowed"; chainKey: string; to: string }
  | { type: "chain_disabled"; chainKey: string; cause: ChainBlock }
  | { type: "allowance_missing"; operation: "swap" | "bridge"; chainKey: string; token: string; symbol: string; spenders: string[]; needed: string }
  | { type: "stale_quote"; operation: "swap" | "bridge"; chainKey: string; quotedAtMs: number; ageMs: number; ttlMs: number }
  | { type: "swap_unavailable"; reason: string }
  | { type: "broadcast_off" }
  | { type: "price_unavailable"; symbol: string };

export type ChainBlock = "disabled" | "not_live" | "no_rpc";

const CHAIN_ACTIONS: Readonly<Record<ChainBlock, (chainKey: string) => string>> = {
  disabled: (chainKey) => `ask the user to add ${chainKey} to ENABLED_CHAINS, take it out of DISABLED_CHAINS, and restart Whale`,
  not_live: (chainKey) => `ask the user to set ${chainKey}:live in SUPPORT_TIERS and restart Whale`,
  no_rpc: (chainKey) => `ask the user to set ${chainByKey(chainKey)?.rpcEnv ?? "the RPC URL"} to an RPC URL for ${chainKey} and restart Whale`,
};

export type BlockerType = Blocker["type"];
export type Severity = "blocking" | "info";

type Rule<T extends BlockerType> = { severity: Severity; nextAction: (blocker: Extract<Blocker, { type: T }>) => string };

const short = (blocker: Shortfall) => formatUnits(BigInt(blocker.needed) - BigInt(blocker.balance), blocker.decimals);
const cents = (usd: number) => Math.max(0, Math.floor(usd * 100) / 100);

function capAction(blocker: Extract<Blocker, { type: "cap_exceeded" }>): string {
  const { flag, env } = CAP_RULES[blocker.cap];
  const saved = `whale caps set${blocker.chainKey === null ? "" : ` --chain ${blocker.chainKey}`} ${flag} <usd>`;
  const raise = { env: `ask the user to raise ${env} and restart Whale`, "whale caps": `ask the user to raise it with ${saved}`, "env and whale caps": `ask the user to raise both ${env} and the saved cap (${saved}), because the lower one applies` }[blocker.layer];
  const lower = blocker.headroomUsd > 0 ? `lower the amount to ${cents(blocker.headroomUsd)} USD or less` : "wait for the next spend day";
  return `${lower}, or ${raise}`;
}

export const BLOCKERS: { [T in BlockerType]: Rule<T> } = {
  no_signer: { severity: "blocking", nextAction: () => "ask the user to set WHALE_SIGNER_KEYSTORE to a whale-signer keystore, restart Whale, and run whale-signer serve" },
  signer_unreachable: { severity: "blocking", nextAction: () => "ask the user to check that WHALE_SIGNER_KEYSTORE names a whale-signer keystore with its .token file beside it, then restart Whale" },
  insufficient_funds: { severity: "blocking", nextAction: (blocker) => `send ${short(blocker)} ${blocker.symbol} to ${blocker.wallet} on ${blocker.chainKey}, or lower the amount` },
  insufficient_gas: { severity: "blocking", nextAction: (blocker) => `send ${short(blocker)} ${blocker.symbol} to ${blocker.wallet} on ${blocker.chainKey} so the wallet keeps its gas reserve` },
  cap_exceeded: { severity: "blocking", nextAction: capAction },
  destination_not_allowed: { severity: "blocking", nextAction: (blocker) => `send to an address in OWNER_WITHDRAW_ADDRESSES, or ask the user to add ${blocker.to} to it and restart Whale` },
  chain_disabled: { severity: "blocking", nextAction: (blocker) => CHAIN_ACTIONS[blocker.cause](blocker.chainKey) },
  allowance_missing: {
    severity: "blocking",
    nextAction: (blocker) =>
      blocker.operation === "swap"
        ? `ask the user to approve ${blocker.needed} of ${blocker.symbol} (smallest unit) to one of ${blocker.spenders.join(", ")}. Whale sends no approval for a swap, or run ready with fix enabled when ALLOW_HOT_APPROVAL=true`
        : `ask the user to approve ${blocker.needed} of ${blocker.symbol} (smallest unit) to one of ${blocker.spenders.join(", ")}, or to set ALLOW_HOT_APPROVAL=true so Whale approves the exact amount during the bridge`,
  },
  stale_quote: { severity: "blocking", nextAction: (blocker) => `fetch a fresh quote for ${blocker.operation} on ${blocker.chainKey}, or run ready with fix enabled` },
  swap_unavailable: { severity: "blocking", nextAction: ({ reason }) => `${reason}. Ask the operator to configure it and restart Whale` },
  broadcast_off: { severity: "info", nextAction: () => "nothing for a dry run or a signed send. A live send is signed and reported, not sent. To send for real, the user sets WHALE_BROADCAST=true and restarts Whale" },
  price_unavailable: { severity: "blocking", nextAction: (blocker) => `Whale has no USD price for ${blocker.symbol}, so it cannot check the caps. Check the asset address and chain, or try again later` },
};

export type WalletFacts = {
  address: string;
  balance: bigint | null;
  native: { symbol: string; decimals: number; balance: bigint | null; reserve: bigint };
  allowances: readonly { spender: string; amount: bigint }[] | null;
};

export type ReadinessFacts = {
  operation: Operation;
  chainKey: string;
  asset: { address: string; symbol: string; decimals: number; native: boolean };
  amount: bigint;
  broadcast: boolean;
  signer: { kind: "missing" } | { kind: "unreadable" } | { kind: "ready"; wallet: WalletFacts };
  blockedChains: readonly { chainKey: string; cause: ChainBlock }[];
  destination: { chainKey: string; address: string; allowed: boolean } | null;
  usd: number | null;
  missingDestinationPrice?: string;
  caps: readonly CapLimit[];
  quote?: { quotedAtMs: number; ageMs: number; ttlMs: number; stale: boolean } | null;
};

function walletBlockers(facts: ReadinessFacts, wallet: WalletFacts): Blocker[] {
  const { chainKey, asset, amount } = facts;
  const out: Blocker[] = [];
  const shortfall = (balance: bigint, needed: bigint, symbol: string, decimals: number): Shortfall => ({ chainKey, wallet: wallet.address, symbol, decimals, balance: balance.toString(), needed: needed.toString() });
  const funds = wallet.balance !== null && wallet.balance < amount ? shortfall(wallet.balance, amount, asset.symbol, asset.decimals) : null;
  if (funds) out.push({ type: "insufficient_funds", ...funds });
  const gasNeeded = wallet.native.reserve + (asset.native ? amount : 0n);
  if (!(asset.native && funds) && wallet.native.balance !== null && wallet.native.balance < gasNeeded) out.push({ type: "insufficient_gas", ...shortfall(wallet.native.balance, gasNeeded, wallet.native.symbol, wallet.native.decimals) });
  if (facts.operation !== "transfer" && wallet.allowances !== null && !wallet.allowances.some((allowance) => allowance.amount >= amount)) {
    out.push({ type: "allowance_missing", operation: facts.operation, chainKey, token: asset.address, symbol: asset.symbol, spenders: wallet.allowances.map((allowance) => allowance.spender), needed: amount.toString() });
  }
  return out;
}

export function assess(facts: ReadinessFacts): Blocker[] {
  const out: Blocker[] = [];
  if (facts.signer.kind === "missing") out.push({ type: "no_signer" });
  if (facts.signer.kind === "unreadable") out.push({ type: "signer_unreachable", reason: SIGNER_UNREADABLE });
  for (const chain of facts.blockedChains) out.push({ type: "chain_disabled", ...chain });
  if (facts.destination && !facts.destination.allowed) out.push({ type: "destination_not_allowed", chainKey: facts.destination.chainKey, to: facts.destination.address });
  if (facts.missingDestinationPrice) out.push({ type: "price_unavailable", symbol: facts.missingDestinationPrice });
  const { usd } = facts;
  if (usd === null) out.push({ type: "price_unavailable", symbol: facts.asset.symbol });
  else {
    for (const cap of facts.caps) {
      if (!(cap.spentUsd + usd <= cap.limitUsd)) out.push({ type: "cap_exceeded", cap: cap.cap, chainKey: cap.chainKey, layer: cap.layer, limitUsd: cap.limitUsd, usd, headroomUsd: cap.limitUsd - cap.spentUsd });
    }
  }
  if (facts.signer.kind === "ready") out.push(...walletBlockers(facts, facts.signer.wallet));
  if (facts.quote?.stale && facts.operation !== "transfer") {
    out.push({ type: "stale_quote", operation: facts.operation, chainKey: facts.chainKey, quotedAtMs: facts.quote.quotedAtMs, ageMs: facts.quote.ageMs, ttlMs: facts.quote.ttlMs });
  }
  if (!facts.broadcast) out.push({ type: "broadcast_off" });
  return out;
}

export type ReportedBlocker = Blocker & { severity: Severity; nextAction: string };

export type ReadinessFix =
  | { blocker: "allowance_missing"; status: "signed" | "sent"; chainKey: string; token: string; spender: string; amount: string; broadcast: boolean; txHash: string; nonce: number; reason: string }
  | { blocker: "allowance_missing"; status: "refused" | "skipped"; chainKey: string; token: string; spender: string | null; amount: string; reason: string }
  | { blocker: "stale_quote"; status: "fixed"; operation: "swap" | "bridge"; chainKey: string; quotedAtMs: number; provider: string | null; buyAmount: string | null }
  | { blocker: "stale_quote"; status: "skipped" | "failed"; operation: "swap" | "bridge"; chainKey: string; reason: string };

export type Readiness = { ready: boolean; blockers: ReportedBlocker[]; fixes?: ReadinessFix[] };

export function verdict(blockers: readonly Blocker[]): Readiness {
  const reported = blockers.map((blocker): ReportedBlocker => {
    const rule = BLOCKERS[blocker.type] as Rule<BlockerType>;
    return { ...blocker, severity: rule.severity, nextAction: rule.nextAction(blocker) };
  });
  return { ready: reported.every((blocker) => blocker.severity !== "blocking"), blockers: reported };
}

export const READY_TOOL = {
  name: "ready",
  description:
    "Check whether a live swap, transfer, or bridge can run now, and what is missing if not. For a swap the asset is the one sold. A transfer needs to. A bridge moves USDC, USDT or ETH from chainKey and needs to and toChainKey. The destination symbol toAsset defaults to the source symbol. amount is in the asset's smallest unit. Optional router names the EVM spender to check or approve for a swap or bridge; optional quotedAtMs checks quote freshness against QUOTE_TTL_MS; optional buyAsset and slippageBps support refreshing a stale swap quote. It returns ready and blockers, each with a type, a severity, its facts, and one nextAction. The types are no_signer, signer_unreachable, insufficient_funds, insufficient_gas, cap_exceeded (it names the cap, its limit, and its layer: env, whale caps, or both), destination_not_allowed, chain_disabled, allowance_missing, stale_quote, swap_unavailable, broadcast_off, and price_unavailable. ready is false while any blocker has severity blocking. broadcast_off is info: a dry run and signing still work, and only a real send is off. With fix false (the default), it signs nothing, sends nothing, and moves no money. With fix true, it resolves only policy-allowed blockers (an exact-amount ERC-20 approval through the signing policy and whale-signer when ALLOW_HOT_APPROVAL is enabled and the spender is allowlisted, and refreshing a stale_quote) and re-checks readiness; it returns fixes, never raises or edits caps or allowlists, and never broadcasts while WHALE_BROADCAST is off.",
  inputSchema: z.toJSONSchema(readinessRequestSchema, { io: "input" }),
} as const;

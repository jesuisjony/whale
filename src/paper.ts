import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { dailyCapReason, perTxRefusal, type ChainCaps } from "./caps.js";
import { addressKey, chainByKey } from "./chains.js";
import { dryRunSwap, type Asset, type CommandDeps, type WalletCommand, type WalletResult } from "./commands.js";
import type { AppConfig } from "./config.js";
import type { ExecutionReport, RouteQuote } from "./domain.js";
import type { PriceOf } from "./prices.js";
import { SMALLEST_UNIT } from "./schemas.js";
import { spendDay } from "./spend.js";
import { holdingOf } from "./usd-prices.js";

export type PaperSwap = Extract<WalletCommand, { kind: "swap"; mode: "paper" }>;

const side = z.object({ chainKey: z.string().min(1), address: z.string().min(1), symbol: z.string().min(1), amount: z.string().regex(/^\d+$/) });

const fillRow = z.object({
  kind: z.literal("fill"),
  idempotencyKey: z.string().min(1),
  atMs: z.number(),
  chainKey: z.string().min(1),
  quoteSource: z.string(),
  route: z.array(z.string()),
  sell: side,
  buy: side.extend({ quotedAmount: z.string().regex(/^\d+$/) }),
  slippageBps: z.number().int().nonnegative(),
  notionalUsd: z.number().positive(),
  quote: z.looseObject({ planId: z.string(), hops: z.array(z.string()), buyAmount: z.string() }),
});

const depositRow = z.object({ kind: z.literal("deposit"), atMs: z.number(), asset: side });

const ledgerRow = z.discriminatedUnion("kind", [fillRow, depositRow]);

export type PaperFill = z.infer<typeof fillRow>;
export type PaperRow = z.infer<typeof ledgerRow>;
export type PaperHolding = z.infer<typeof side>;

export function paperLedgerPath(env: NodeJS.ProcessEnv): string | null {
  if (env.WHALE_PAPER_LEDGER) return env.WHALE_PAPER_LEDGER;
  const base = env.XDG_DATA_HOME || (env.HOME ? join(env.HOME, ".local", "share") : null);
  return base ? join(base, "whale", "paper-ledger.jsonl") : null;
}

export function readLedger(path: string): PaperRow[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      const parsed = ledgerRow.safeParse(JSON.parse(line));
      if (!parsed.success) throw new Error(`${path} line ${index + 1} is not a Whale paper ledger row`);
      return parsed.data;
    });
}

function appendRow(path: string, rows: readonly PaperRow[], row: PaperRow): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, [...rows, row].map((item) => `${JSON.stringify(item)}\n`).join(""), { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}

const holdingKey = (chainKey: string, address: string) => `${chainKey}:${addressKey(chainKey, address)}`;

export function paperHoldings(rows: readonly PaperRow[]): PaperHolding[] {
  const held = new Map<string, PaperHolding & { raw: bigint }>();
  const move = (asset: PaperHolding, delta: bigint) => {
    const key = holdingKey(asset.chainKey, asset.address);
    const known = held.get(key) ?? { ...asset, raw: 0n };
    held.set(key, { ...known, raw: known.raw + delta });
  };
  for (const row of rows) {
    if (row.kind === "deposit") move(row.asset, BigInt(row.asset.amount));
    else {
      move(row.sell, -BigInt(row.sell.amount));
      move(row.buy, BigInt(row.buy.amount));
    }
  }
  return [...held.values()].filter((item) => item.raw > 0n).map(({ raw, ...item }) => ({ ...item, amount: raw.toString() }));
}

function paperBalance(rows: readonly PaperRow[], asset: Asset): bigint {
  const key = holdingKey(asset.chainKey, asset.address);
  return BigInt(paperHoldings(rows).find((item) => holdingKey(item.chainKey, item.address) === key)?.amount ?? "0");
}

export function depositPaper(path: string, asset: Asset, amount: string, now = Date.now()): PaperHolding[] {
  if (!SMALLEST_UNIT.test(amount)) throw new Error("the deposit amount must be a positive whole number in the asset's smallest unit");
  const rows = readLedger(path);
  appendRow(path, rows, { kind: "deposit", atMs: now, asset: { chainKey: asset.chainKey, address: asset.address, symbol: asset.symbol, amount } });
  return paperHoldings(readLedger(path));
}

export type PaperCaps = Pick<AppConfig, "maxUsdPerTrade" | "dailyUsdCap" | "spendTimezone"> & { chainCaps?: ChainCaps };

function refusal(rows: readonly PaperRow[], command: PaperSwap, caps: PaperCaps, now: number): string | null {
  const chainKey = command.sell.chainKey;
  const overTrade = perTxRefusal(caps, chainKey, command.notionalUsd);
  if (overTrade) return overTrade;
  const day = spendDay(new Date(now), caps.spendTimezone);
  const today = rows.filter((row): row is PaperFill => row.kind === "fill" && spendDay(new Date(row.atMs), caps.spendTimezone) === day);
  const spent = today.reduce((sum, row) => sum + row.notionalUsd, 0);
  const chainSpent = today.filter((row) => row.chainKey === chainKey).reduce((sum, row) => sum + row.notionalUsd, 0);
  const chainDaily = caps.chainCaps?.[chainKey]?.daily;
  if ((caps.dailyUsdCap !== null && spent + command.notionalUsd > caps.dailyUsdCap) || (chainDaily !== undefined && chainSpent + command.notionalUsd > chainDaily)) return dailyCapReason(caps, chainKey);
  if (!SMALLEST_UNIT.test(command.sellAmount)) return "sellAmount must be a positive whole number in the sell asset's smallest unit";
  const balance = paperBalance(rows, command.sell);
  if (BigInt(command.sellAmount) > balance) return `paper swap of ${command.sellAmount} ${command.sell.symbol} is over the paper balance of ${balance}. add to it with whale paper deposit`;
  return null;
}

export function paperReport(fill: PaperFill): ExecutionReport {
  return {
    idempotencyKey: fill.idempotencyKey,
    mode: "paper",
    decision: "sent",
    reason: `paper fill of ${fill.buy.amount} ${fill.buy.symbol} for ${fill.sell.amount} ${fill.sell.symbol} via ${fill.quoteSource}. nothing was signed or sent`,
    venue: fill.chainKey,
    route: fill.quote as RouteQuote,
    latency: { alertReceivedMs: fill.atMs },
    held: { token: fill.buy.address, amount: fill.buy.amount },
  };
}

function skipped(command: PaperSwap, reason: string, now: number): WalletResult {
  return { kind: "swap", report: { idempotencyKey: command.idempotencyKey, mode: "paper", decision: "skipped", reason, venue: command.buy.chainKey, route: null, latency: { alertReceivedMs: now } } };
}

export type PaperDeps = {
  ledger: string;
  caps: PaperCaps;
  swapLimits: NonNullable<CommandDeps["swapLimits"]>;
  quote?: CommandDeps["quote"];
  screen: (asset: Asset) => Promise<"allow" | "deny">;
  prices: (assets: readonly Asset[]) => Promise<PriceOf>;
  now?: () => number;
};

function priorFill(rows: readonly PaperRow[], command: PaperSwap): PaperFill | undefined {
  const fill = rows.find((row): row is PaperFill => row.kind === "fill" && row.idempotencyKey === command.idempotencyKey);
  if (!fill) return undefined;
  const same = (asset: Asset, side: PaperHolding) => asset.chainKey === side.chainKey && addressKey(asset.chainKey, asset.address) === addressKey(side.chainKey, side.address);
  if (!same(command.sell, fill.sell) || !same(command.buy, fill.buy) || command.sellAmount !== fill.sell.amount || command.slippageBps !== fill.slippageBps || command.notionalUsd !== fill.notionalUsd) {
    throw new Error("this idempotencyKey was used for a different command");
  }
  return fill;
}

export async function paperSwap(command: PaperSwap, deps: PaperDeps): Promise<WalletResult> {
  const now = deps.now?.() ?? Date.now();
  const prior = priorFill(readLedger(deps.ledger), command);
  if (prior) return { kind: "swap", report: paperReport(prior) };
  const early = refusal(readLedger(deps.ledger), command, deps.caps, now);
  if (early) return skipped(command, early, now);
  const quoted = await dryRunSwap({ ...command, mode: "dry_run" }, { swapLimits: deps.swapLimits, ...(deps.quote ? { quote: deps.quote } : {}) });
  if (quoted.status !== "would_swap") return skipped(command, quoted.reason, now);
  if ((await deps.screen(command.buy)) !== "allow") return skipped(command, "token screening rejected the contract", now);
  const priceOf = await deps.prices([command.sell, command.buy]);
  for (const asset of [command.sell, command.buy]) if (priceOf(holdingOf(asset)) === null) return skipped(command, `no USD price for ${asset.symbol}`, now);
  const route = quoted.quote;
  const rows = readLedger(deps.ledger);
  const again = priorFill(rows, command);
  if (again) return { kind: "swap", report: paperReport(again) };
  const late = refusal(rows, command, deps.caps, now);
  if (late) return skipped(command, late, now);
  if (!/^\d+$/.test(route.buyAmount)) return skipped(command, "the quote has no whole-number output", now);
  const quotedAmount = BigInt(route.buyAmount);
  const fill: PaperFill = {
    kind: "fill",
    idempotencyKey: command.idempotencyKey,
    atMs: now,
    chainKey: command.sell.chainKey,
    quoteSource: route.provider ?? route.planId,
    route: route.hops,
    sell: { chainKey: command.sell.chainKey, address: command.sell.address, symbol: command.sell.symbol, amount: command.sellAmount },
    buy: { chainKey: command.buy.chainKey, address: command.buy.address, symbol: command.buy.symbol, amount: ((quotedAmount * BigInt(10_000 - command.slippageBps)) / 10_000n).toString(), quotedAmount: quotedAmount.toString() },
    slippageBps: command.slippageBps,
    notionalUsd: command.notionalUsd,
    quote: route,
  };
  appendRow(deps.ledger, rows, fill);
  return { kind: "swap", report: paperReport(fill) };
}

const PAPER_USAGE = "usage: paper deposit --chain <chain> --address <token> --symbol <symbol> --amount <smallest unit> | paper show";

export function runPaper(env: NodeJS.ProcessEnv, argv: readonly string[], now = Date.now()) {
  const ledger = paperLedgerPath(env);
  if (!ledger) throw new Error("set HOME, XDG_DATA_HOME or WHALE_PAPER_LEDGER so whale knows where to keep the paper ledger");
  const [action, ...rest] = argv;
  const flag = (name: string) => {
    const index = rest.indexOf(name);
    return index < 0 ? null : (rest[index + 1] ?? null);
  };
  if (action === "show" && rest.length === 0) return { ledger, holdings: paperHoldings(readLedger(ledger)) };
  if (action !== "deposit") throw new Error(PAPER_USAGE);
  const chainKey = flag("--chain");
  const address = flag("--address");
  const symbol = flag("--symbol");
  const amount = flag("--amount");
  const spec = chainKey ? chainByKey(chainKey) : undefined;
  if (!spec || !address || !symbol || !amount) throw new Error(PAPER_USAGE);
  return { ledger, holdings: depositPaper(ledger, { chain: spec.chain, chainKey: spec.key, address, symbol, decimals: null }, amount, now) };
}

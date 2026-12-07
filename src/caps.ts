import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { chainByKey } from "./chains.js";
import { BITCOIN_KEY } from "./bitcoin/wallet.js";
import type { AppConfig } from "./config/types.js";

export const CAP_KINDS = ["perTx", "daily", "bridgePerTx", "bridgeDaily", "bridgeFeeBps", "perpLeverage", "withdrawPerTx", "withdrawDaily", "slippageMaxBps", "bitcoinFeeSats", "bitcoinFeeRate", "bitcoinInputs"] as const;
export type CapKind = (typeof CAP_KINDS)[number];
export const CHAIN_CAP_KINDS = ["perTx", "daily"] as const;
export type ChainCapKind = (typeof CHAIN_CAP_KINDS)[number];
export type ChainCaps = Readonly<Record<string, Partial<Record<ChainCapKind, number>>>>;

type Rule = { flag: string; env: string; unit: "USD" | "bps" | "x" | "sats" | "sat/vB" | "inputs"; min: number; max: number; integer: boolean };

const usd = (flag: string, env: string): Rule => ({ flag, env, unit: "USD", min: Number.MIN_VALUE, max: Number.MAX_VALUE, integer: false });

export const CAP_RULES: Readonly<Record<CapKind, Rule>> = {
  perTx: usd("--per-tx", "MAX_USD_PER_TRADE"),
  daily: usd("--daily", "DAILY_USD_CAP"),
  bridgePerTx: usd("--bridge-per-tx", "MAX_BRIDGE_USD"),
  bridgeDaily: usd("--bridge-daily", "DAILY_BRIDGE_USD_CAP"),
  bridgeFeeBps: { flag: "--bridge-fee-bps", env: "MAX_BRIDGE_FEE_BPS", unit: "bps", min: 0, max: 10_000, integer: true },
  perpLeverage: { flag: "--perp-leverage", env: "MAX_PERP_LEVERAGE", unit: "x", min: 1, max: 50, integer: true },
  withdrawPerTx: usd("--withdraw-per-tx", "MAX_WITHDRAW_AMOUNT"),
  withdrawDaily: usd("--withdraw-daily", "MAX_WITHDRAW_DAILY_AMOUNT"),
  slippageMaxBps: { flag: "--slippage-max-bps", env: "SLIPPAGE_HARD_MAX_BPS", unit: "bps", min: 1, max: 10_000, integer: true },
  bitcoinFeeSats: { flag: "--bitcoin-fee-sats", env: "BITCOIN_MAX_FEE_SATS", unit: "sats", min: 1, max: Number.MAX_SAFE_INTEGER, integer: true },
  bitcoinFeeRate: { flag: "--bitcoin-fee-rate", env: "BITCOIN_MAX_FEE_RATE", unit: "sat/vB", min: Number.MIN_VALUE, max: Number.MAX_VALUE, integer: false },
  bitcoinInputs: { flag: "--bitcoin-inputs", env: "BITCOIN_MAX_INPUTS", unit: "inputs", min: 1, max: 100, integer: true },
};

type CapConfig = Pick<AppConfig, "maxUsdPerTrade" | "dailyUsdCap" | "maxBridgeUsd" | "dailyBridgeUsdCap" | "maxBridgeFeeBps" | "maxLeverage" | "maxWithdrawAmount" | "maxWithdrawDailyAmount" | "slippageHardMaxBps" | "bitcoin" | "chainCaps">;

type Field = { get(config: CapConfig): number | null; set(config: CapConfig, value: number | null): CapConfig };

const plain = (key: "maxUsdPerTrade" | "dailyUsdCap" | "maxBridgeUsd" | "dailyBridgeUsdCap" | "maxBridgeFeeBps" | "maxLeverage" | "maxWithdrawAmount" | "maxWithdrawDailyAmount" | "slippageHardMaxBps"): Field => ({
  get: (config) => config[key],
  set: (config, value) => ({ ...config, [key]: value }),
});

const bitcoinField = (key: "maxFeeSats" | "maxFeeRate" | "maxInputs"): Field => ({
  get: (config) => (config.bitcoin?.[key] === null || config.bitcoin?.[key] === undefined ? null : Number(config.bitcoin[key])),
  set: (config, value) => (config.bitcoin ? { ...config, bitcoin: { ...config.bitcoin, [key]: key === "maxFeeSats" && value !== null ? BigInt(value) : value } } : config),
});

const FIELDS: Readonly<Record<CapKind, Field>> = {
  perTx: plain("maxUsdPerTrade"),
  daily: plain("dailyUsdCap"),
  bridgePerTx: plain("maxBridgeUsd"),
  bridgeDaily: plain("dailyBridgeUsdCap"),
  bridgeFeeBps: plain("maxBridgeFeeBps"),
  perpLeverage: plain("maxLeverage"),
  withdrawPerTx: plain("maxWithdrawAmount"),
  withdrawDaily: plain("maxWithdrawDailyAmount"),
  slippageMaxBps: plain("slippageHardMaxBps"),
  bitcoinFeeSats: bitcoinField("maxFeeSats"),
  bitcoinFeeRate: bitcoinField("maxFeeRate"),
  bitcoinInputs: bitcoinField("maxInputs"),
};

export function capValue(kind: CapKind, raw: unknown): number {
  const rule = CAP_RULES[kind];
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  const fits = typeof value === "number" && Number.isFinite(value) && value >= rule.min && value <= rule.max && (!rule.integer || Number.isInteger(value));
  if (!fits) {
    const range = rule.integer ? `a whole number from ${rule.min} to ${rule.max}` : "a positive finite number";
    throw new Error(`${rule.flag} must be ${range} of ${rule.unit}`);
  }
  return value;
}

export function capChain(key: string): string {
  if (key !== BITCOIN_KEY && !chainByKey(key)) throw new Error(`--chain ${key} is not a known chain`);
  return key;
}

const capsRecord = z.record(z.string(), z.unknown()).transform((record, ctx) => {
  const out: Partial<Record<CapKind, number>> = {};
  for (const [key, value] of Object.entries(record)) {
    try {
      if (!(CAP_KINDS as readonly string[]).includes(key)) throw new Error(`${key} is not a cap`);
      out[key as CapKind] = capValue(key as CapKind, value);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
});

const capsFile = z
  .object({ version: z.literal(1), caps: capsRecord, chains: z.record(z.string(), capsRecord) })
  .strict()
  .superRefine((file, ctx) => {
    for (const [chain, caps] of Object.entries(file.chains)) {
      if (chain !== BITCOIN_KEY && !chainByKey(chain)) ctx.addIssue({ code: "custom", message: `${chain} is not a known chain` });
      if (Object.keys(caps).some((kind) => !(CHAIN_CAP_KINDS as readonly string[]).includes(kind))) ctx.addIssue({ code: "custom", message: `${chain} holds a cap other than perTx or daily` });
    }
  });

export type StoredCaps = { version: 1; caps: Partial<Record<CapKind, number>>; chains: Record<string, Partial<Record<ChainCapKind, number>>> };

export const NO_CAPS: StoredCaps = { version: 1, caps: {}, chains: {} };

export function capsPath(env: NodeJS.ProcessEnv): string | null {
  if (env.WHALE_CAPS_FILE) return env.WHALE_CAPS_FILE;
  const base = env.XDG_CONFIG_HOME || (env.HOME ? join(env.HOME, ".config") : null);
  return base ? join(base, "whale", "caps.json") : null;
}

export function readCaps(path: string | null): StoredCaps {
  if (!path) return NO_CAPS;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return NO_CAPS;
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not a Whale caps file`);
  }
  const parsed = capsFile.safeParse(json);
  if (!parsed.success) throw new Error(`${path} is not a Whale caps file: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
  return parsed.data as StoredCaps;
}

export function writeCaps(path: string, caps: StoredCaps): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = openSync(temporary, "wx", 0o600);
  try {
    writeSync(handle, `${JSON.stringify(caps, null, 2)}\n`);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  try {
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function setCaps(stored: StoredCaps, chain: string | null, values: Partial<Record<CapKind, number>>): StoredCaps {
  const kinds = Object.keys(values) as CapKind[];
  if (kinds.length === 0) throw new Error(`caps set needs at least one of ${CAP_KINDS.map((kind) => CAP_RULES[kind].flag).join(", ")}`);
  if (chain === null) return { ...stored, caps: { ...stored.caps, ...values } };
  const other = kinds.find((kind) => !(CHAIN_CAP_KINDS as readonly string[]).includes(kind));
  if (other) throw new Error(`--chain takes only --per-tx and --daily, not ${CAP_RULES[other].flag}`);
  return { ...stored, chains: { ...stored.chains, [capChain(chain)]: { ...stored.chains[chain], ...values } } };
}

export function clearCaps(stored: StoredCaps, scope: { chain: string | null; all: boolean }): StoredCaps {
  if (scope.all) return NO_CAPS;
  if (scope.chain === null) return { ...stored, caps: {} };
  const chains = { ...stored.chains };
  delete chains[capChain(scope.chain)];
  return { ...stored, chains };
}

export function withCaps<T extends CapConfig>(config: T, stored: StoredCaps): T {
  let out: CapConfig = config;
  for (const kind of CAP_KINDS) {
    const persisted = stored.caps[kind];
    if (persisted === undefined) continue;
    const field = FIELDS[kind];
    const current = field.get(out);
    out = field.set(out, current === null ? persisted : Math.min(current, persisted));
  }
  return { ...config, ...out, chainCaps: stored.chains };
}

export function capFields(config: CapConfig): CapConfig {
  const { maxUsdPerTrade, dailyUsdCap, maxBridgeUsd, dailyBridgeUsdCap, maxBridgeFeeBps, maxLeverage, maxWithdrawAmount, maxWithdrawDailyAmount, slippageHardMaxBps, bitcoin, chainCaps } = config;
  return { maxUsdPerTrade, dailyUsdCap, maxBridgeUsd, dailyBridgeUsdCap, maxBridgeFeeBps, maxLeverage, maxWithdrawAmount, maxWithdrawDailyAmount, slippageHardMaxBps, bitcoin, chainCaps };
}

export type CapView = { value: number | "unlimited"; unit: string; source: "unset" | "env" | "whale caps" | "env and whale caps" };

export function capsReport(envConfig: CapConfig, stored: StoredCaps, path: string | null) {
  const effective = withCaps(envConfig, stored);
  const view = (kind: CapKind, fromEnv: number | null, fromFile: number | undefined, value: number | null): CapView => ({
    value: value ?? "unlimited",
    unit: CAP_RULES[kind].unit,
    source: fromEnv !== null && fromFile !== undefined ? "env and whale caps" : fromEnv !== null ? "env" : fromFile !== undefined ? "whale caps" : "unset",
  });
  const caps = Object.fromEntries(CAP_KINDS.map((kind) => [kind, view(kind, FIELDS[kind].get(envConfig), stored.caps[kind], FIELDS[kind].get(effective))]));
  const chains = Object.fromEntries(
    Object.entries(stored.chains).map(([chain, values]) => [chain, Object.fromEntries(CHAIN_CAP_KINDS.map((kind) => [kind, view(kind, null, values[kind], values[kind] ?? null)]))]),
  );
  return { file: path, bitcoinConfigured: envConfig.bitcoin !== null, caps, chains };
}

export function perTxRefusal(config: Pick<AppConfig, "maxUsdPerTrade"> & { chainCaps?: ChainCaps }, chainKey: string, usd: number): string | null {
  if (config.maxUsdPerTrade !== null && !(usd <= config.maxUsdPerTrade)) return `notional exceeds ${config.maxUsdPerTrade} USD`;
  const chain = config.chainCaps?.[chainKey]?.perTx;
  if (chain !== undefined && !(usd <= chain)) return `notional exceeds ${chain} USD on ${chainKey}`;
  return null;
}

export function dailyCapReason(config: Pick<AppConfig, "dailyUsdCap"> & { chainCaps?: ChainCaps }, chainKey: string | undefined): string {
  const chain = chainKey === undefined ? undefined : config.chainCaps?.[chainKey]?.daily;
  const parts = [config.dailyUsdCap === null ? null : `daily cap ${config.dailyUsdCap} USD`, chain === undefined ? null : `daily cap ${chain} USD on ${chainKey}`].filter((part) => part !== null);
  return parts.length > 0 ? parts.join(" or ") : "daily cap";
}

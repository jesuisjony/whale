import { z } from "zod";
import { CAP_KINDS, CAP_RULES, capChain, capValue, capsPath, capsReport, clearCaps, readCaps, setCaps, writeCaps, type CapKind } from "./caps.js";
import { loadEnvConfig } from "./config/load.js";

export type CapsRequest = { action: "show" } | { action: "set"; chain: string | null; values: Partial<Record<CapKind, number>> } | { action: "clear"; chain: string | null; all: boolean };

export function runCaps(env: NodeJS.ProcessEnv, request: CapsRequest) {
  const path = capsPath(env);
  if (!path) throw new Error("set HOME, XDG_CONFIG_HOME or WHALE_CAPS_FILE so whale knows where to keep caps");
  if (request.action === "set") writeCaps(path, setCaps(readCaps(path), request.chain, request.values));
  if (request.action === "clear") writeCaps(path, clearCaps(readCaps(path), request));
  return capsReport(loadEnvConfig(env), readCaps(path), path);
}

const USAGE = `usage: caps show | caps set [--chain <chain>] ${CAP_KINDS.map((kind) => `[${CAP_RULES[kind].flag} <n>]`).join(" ")} | caps clear [--chain <chain>] [--all]`;

export function parseCapsArgs(argv: readonly string[]): CapsRequest {
  const [action, ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let index = 0; index < rest.length; index++) {
    const name = rest[index] ?? "";
    if (!name.startsWith("--")) throw new Error(USAGE);
    if (name === "--all") {
      flags.set(name, true);
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined) throw new Error(`${name} needs a value`);
    flags.set(name, value);
    index++;
  }
  const chainFlag = flags.get("--chain");
  const chain = typeof chainFlag === "string" ? capChain(chainFlag) : null;
  const known = new Set(["--chain", "--all", ...CAP_KINDS.map((kind) => CAP_RULES[kind].flag)]);
  const unknown = [...flags.keys()].find((name) => !known.has(name));
  if (unknown) throw new Error(`${unknown} is not a caps flag. ${USAGE}`);
  if (action === "show" && flags.size === 0) return { action: "show" };
  if (action === "clear" && CAP_KINDS.every((kind) => !flags.has(CAP_RULES[kind].flag))) return { action: "clear", chain, all: flags.get("--all") === true };
  if (action === "set" && !flags.has("--all")) {
    const values: Partial<Record<CapKind, number>> = {};
    for (const kind of CAP_KINDS) {
      const raw = flags.get(CAP_RULES[kind].flag);
      if (raw !== undefined) values[kind] = capValue(kind, raw);
    }
    return { action: "set", chain, values };
  }
  throw new Error(USAGE);
}

const capArgs = Object.fromEntries(CAP_KINDS.map((kind) => [kind, z.union([z.number(), z.string()]).optional()]));
const toolArgs = z.object({ action: z.enum(["show", "set", "clear"]), chain: z.string().optional(), all: z.boolean().optional(), ...capArgs }).strict();

export function capsToolRequest(args: Record<string, unknown>): CapsRequest {
  const parsed = toolArgs.parse(args) as { action: "show" | "set" | "clear"; chain?: string; all?: boolean } & Partial<Record<CapKind, number | string>>;
  const chain = parsed.chain === undefined ? null : capChain(parsed.chain);
  if (parsed.action === "show") return { action: "show" };
  if (parsed.action === "clear") return { action: "clear", chain, all: parsed.all === true };
  const values: Partial<Record<CapKind, number>> = {};
  for (const kind of CAP_KINDS) if (parsed[kind] !== undefined) values[kind] = capValue(kind, parsed[kind]);
  return { action: "set", chain, values };
}

export const CAPS_TOOL = {
  name: "caps",
  description: `Show, set or clear Whale's spending caps. Whale has no caps by default: an unset cap is unlimited, and a set cap refuses anything over it. action show lists every cap with its value or "unlimited" and whether it comes from the environment or from caps saved here. action set saves the caps you pass: ${CAP_KINDS.map((kind) => `${kind} (${CAP_RULES[kind].unit}, like ${CAP_RULES[kind].env})`).join(", ")}. With chain, set takes only perTx and daily, in USD, for that chain. action clear removes saved caps: with chain for that chain, with all for every saved cap, and otherwise the caps that apply to every chain. A cap set in the environment always applies, and the stricter of it and a saved cap wins. Caps persist across restarts. It moves no money.`,
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["show", "set", "clear"] },
      chain: { type: "string", description: "Chain key, for example base, solana, hypercore or bitcoin." },
      all: { type: "boolean", description: "With clear, remove every saved cap." },
      ...Object.fromEntries(CAP_KINDS.map((kind) => [kind, { type: "number", description: `${CAP_RULES[kind].unit}, like ${CAP_RULES[kind].env}` }])),
    },
    required: ["action"],
    additionalProperties: false,
  },
} as const;

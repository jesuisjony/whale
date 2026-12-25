import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { z } from "zod";
import { run, type WalletCommand } from "./commands.js";
import type { LocalSend, LocalSendOutcome } from "./local-sends.js";
import { PERP_CANCEL_TOOL, PERP_TOOL, paperPerp, paperPerpCancel, paperPerpDeps, perpCancelSchema, perpOrderSchema, type LocalPerpCancel, type LocalPerpOrder } from "./local-perps.js";
import { BINANCE_PERP_TOOL, binancePerpDepsFromConfig, parseBinancePerp, runBinancePerp } from "./binance-futures/index.js";
import { bridgeNeedsSigner, bridgeRequestSchema, liveBridgeSchema } from "./schemas.js";
import { CAPS_TOOL, capsToolRequest, runCaps } from "./caps-command.js";
import { READY_TOOL, parseReadiness } from "./readiness.js";
import { FIND_TOKEN_TOOL, findToken, parseFindToken } from "./find-token.js";
import { VERIFY_TX_TOOL, parseVerifyTx, verifyTx, type VerifyTxReaders } from "./verify-tx.js";
import { loadConfig } from "./config.js";
import { loadEnvConfig } from "./config/load.js";

const bridgeToolSchema = bridgeRequestSchema.extend({ idempotencyKey: z.string().min(1).max(200).optional(), mode: z.enum(["dry_run", "live"]).optional() });

export type McpDeps = {
  executorUrl: string;
  executorAuthToken: string | null;
  fetchImpl?: typeof fetch;
  runCommand?: typeof run;
  localSend?: (command: LocalSend) => Promise<LocalSendOutcome>;
  env?: NodeJS.ProcessEnv;
  verifyTxReaders?: VerifyTxReaders;
  lastSignerPoll?: () => number | null;
};

const assetSchema = {
  type: "object",
  properties: {
    chain: { type: "object" },
    chainKey: { type: "string" },
    address: { type: "string" },
    symbol: { type: "string" },
    decimals: { type: ["number", "null"] },
  },
  required: ["chain", "chainKey", "address", "symbol", "decimals"],
};

export const TOOLS = [
  { name: "wallet_status", description: "Read local configuration or configured executor status. Local mode reports network settings and caps without contacting a wallet or moving money.", inputSchema: { type: "object", properties: {} } },
  { name: "quote", description: "Quote a swap. With no provider this skips and does not hit the network.", inputSchema: { type: "object", properties: { sell: assetSchema, buy: assetSchema, sellAmount: { type: "string" }, taker: { type: ["string", "null"] }, slippageBps: { type: "number" } }, required: ["sell", "buy", "sellAmount", "slippageBps"] } },
  { name: "swap", description: "Swap on one chain. The default dry_run quotes the best signable route and returns would_swap, or skipped with the reason, and signs nothing. mode live needs whale-signer: For automatic funding in live mode, set sell to auto and omit sellAmount. Whale compares funded native and configured quote assets for notionalUsd while keeping native reserves. For an explicit asset Whale sells exactly sellAmount in base units or refuses, checks notionalUsd against the sell price within slippageBps, checks its caps, builds and simulates the transaction, and asks whale-signer, whose refusal is final. With WHALE_BROADCAST off the signed job is reported and not sent. mode paper quotes the same way as dry_run and returns paper_fill with a simulated fill: the sold amount, the quoted output and that output less slippageBps, the route, and the quote source. Paper checks notionalUsd when supplied, checks no caps, keeps no record, and signs and sends nothing, even with WHALE_BROADCAST on.", inputSchema: { type: "object", properties: { idempotencyKey: { type: "string" }, sell: { oneOf: [assetSchema, { const: "auto" }] }, buy: assetSchema, sellAmount: { type: "string" }, slippageBps: { type: "number" }, mode: { type: "string", enum: ["dry_run", "live", "paper"] }, notionalUsd: { type: "number" } }, required: ["idempotencyKey", "sell", "buy", "slippageBps"], oneOf: [{ required: ["sellAmount"], properties: { sell: assetSchema } }, { required: ["mode", "notionalUsd"], properties: { sell: { const: "auto" }, mode: { const: "live" } }, not: { required: ["sellAmount"] } }] } },
  { name: "bridge", description: "Bridge USDC or USDT between EVM chains to an owner address on an enabled chain. amount is in the asset's smallest unit. The default dry_run fetches routes from LI.FI, Across, and Relay, ranks them by fee, and signs nothing. mode live needs whale-signer and an idempotencyKey: Whale refuses it until MAX_USD_PER_TRADE, DAILY_USD_CAP, MAX_BRIDGE_USD, DAILY_BRIDGE_USD_CAP and MAX_BRIDGE_FEE_BPS are set, then takes the cheapest LI.FI or Across route inside them (Relay is quote-only), screens both tokens, reserves the spend, simulates, applies its signing policy, and asks whale-signer, whose refusal is final. With WHALE_BROADCAST off the signed transactions are reported and not sent.", inputSchema: z.toJSONSchema(bridgeToolSchema, { io: "input" }) },
  { name: "balance", description: "Read holdings for one chain and address. On Solana this includes SPL tokens. With no reader this fails.", inputSchema: { type: "object", properties: { chainKey: { type: "string" }, address: { type: "string" } }, required: ["chainKey", "address"] } },
  PERP_TOOL,
  PERP_CANCEL_TOOL,
  { name: "perp_positions", description: "Read the Hyperliquid perp account from HYPERLIQUID_ACCOUNT_ADDRESS, or whale-signer's EVM address: account value, margin used, withdrawable, each position with side, size, entry, mark, liquidation price, unrealized PnL, leverage and funding, and the open orders. Each order has kind limit or trigger. A trigger order (stop, take profit, or trailing stop) carries orderType, triggerPx, triggerCondition and isMarket. triggerPx is null while a trailing stop waits for activation. A stop that has fired and still rests is a limit order. An order of unknown shape is listed in unreadableOrders with its oid, coin, orderType and the reason, so openOrders is complete only when unreadableOrders is empty. A trigger with isPositionTpsl true closes the whole position, so its size is \"entire position\". Take-profit and stop orders attached to a pending order are listed under that order in attached. Numbers are Hyperliquid's decimal strings in USD or coin units. Funding paid is positive. It moves no money.", inputSchema: { type: "object", properties: {} } },
  BINANCE_PERP_TOOL,
  { name: "transfer", description: "Transfer to an owner address. amount is in the asset's smallest unit. The default dry_run sends nothing. mode live needs whale-signer: the destination must be in OWNER_WITHDRAW_ADDRESSES and inside Whale's USD caps, and whale-signer's refusal is final. With WHALE_BROADCAST off the signed job is reported and not sent.", inputSchema: { type: "object", properties: { idempotencyKey: { type: "string" }, asset: assetSchema, to: { type: "string" }, amount: { type: "string" }, mode: { type: "string", enum: ["dry_run", "live"] } }, required: ["idempotencyKey", "asset", "to", "amount"] } },
  { name: "bitcoin_wallet", description: "Read the native Bitcoin wallet: its P2WPKH address for BITCOIN_NETWORK, the confirmed and pending sats, and the USD value. Send BTC to this address to receive. It moves no money.", inputSchema: { type: "object", properties: {} } },
  { name: "portfolio", description: "Read what the wallet holds on every enabled chain in one call: per chain the native balance, the token balances (SPL tokens on Solana) and a USD estimate from Whale's prices, plus a total. It reads the EVM and Solana addresses of whale-signer's keystore, or TURNKEY_EVM_ADDRESS and TURNKEY_SOLANA_ADDRESS, and the Bitcoin wallet when BITCOIN_NETWORK is set. A chain whose read fails is listed as failed with the reason and the rest still return. A token with no price has usd null and is left out of the total, which lists it under excluded. It signs and sends nothing.", inputSchema: { type: "object", properties: {} } },
  FIND_TOKEN_TOOL,
  { name: "send_bitcoin", description: "Send native BTC to an address in BITCOIN_WITHDRAW_ADDRESSES. sats is an integer number of satoshis. The default dry_run plans the coins and fee and signs nothing. mode live needs whale-signer: Whale refuses a fee rate above BITCOIN_MAX_FEE_RATE, checks its USD caps, and asks whale-signer, whose refusal is final. With WHALE_BROADCAST on, the signed transaction must pass testmempoolaccept through the indexer before it is broadcast. With WHALE_BROADCAST off the signed transaction is returned and not sent.", inputSchema: { type: "object", properties: { idempotencyKey: { type: "string" }, to: { type: "string" }, sats: { type: "string" }, mode: { type: "string", enum: ["dry_run", "live"] } }, required: ["idempotencyKey", "to", "sats"] } },
  CAPS_TOOL,
  READY_TOOL,
  VERIFY_TX_TOOL,
] as const;

const sendBitcoinArgs = z.object({ idempotencyKey: z.string().min(1).max(200), to: z.string().min(1).max(100), sats: z.string().max(20), mode: z.enum(["dry_run", "live"]).optional() });

async function callHttp(deps: McpDeps, route: string): Promise<unknown> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const headers: Record<string, string> = {};
  if (deps.executorAuthToken) headers.authorization = `Bearer ${deps.executorAuthToken}`;
  const response = await fetchImpl(`${deps.executorUrl.replace(/\/$/, "")}${route}`, { method: "GET", headers });
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { status: response.status, text: text.slice(0, 500) };
  }
}

function commandFrom(name: string, args: Record<string, unknown>, liveSigner: boolean): WalletCommand {
  if (name === "swap" && args.sell === "auto") {
    if (args.mode !== "live" || !liveSigner) throw new Error("automatic funding needs live mode and whale-signer");
    if (args.sellAmount !== undefined) throw new Error("automatic funding excludes sellAmount");
  }
  if (name === "swap" && args.mode === "live" && liveSigner) {
    if (!(typeof args.notionalUsd === "number" && args.notionalUsd > 0)) throw new Error("a live swap needs notionalUsd, a positive USD amount");
    return { ...args, kind: "swap", mode: "live", notionalUsd: args.notionalUsd } as WalletCommand;
  }
  if (name === "swap" && args.mode === "paper") return { ...args, kind: "swap", mode: "paper" } as WalletCommand;
  if (name === "swap") return { ...args, kind: "swap", mode: "dry_run" } as WalletCommand;
  if (name === "bridge") {
    const { fromChainKey, destination, asset, amount } = bridgeToolSchema.parse(args);
    return { kind: "bridge", fromChainKey, destination, asset, amount };
  }
  if (name === "transfer") return { ...args, kind: name, mode: args.mode === "live" ? "live" : "dry_run" } as WalletCommand;
  if (name === "send_bitcoin") {
    const parsed = sendBitcoinArgs.parse(args);
    return { kind: "send_bitcoin", idempotencyKey: parsed.idempotencyKey, to: parsed.to, sats: parsed.sats, mode: parsed.mode ?? "dry_run" };
  }
  if (name === "bitcoin_wallet") return { kind: "bitcoin_wallet" };
  if (name === "perp_positions") return { kind: "perp_positions" };
  if (name === "portfolio") return { kind: "portfolio" };
  if (name === "quote" || name === "balance") return { ...args, kind: name } as WalletCommand;
  throw new Error(`unknown tool ${name}`);
}

export async function callTool(deps: McpDeps, name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === "wallet_status") {
    if (deps.executorUrl !== "http://127.0.0.1:8788" || deps.executorAuthToken) return callHttp(deps, "/status");
    const config = loadConfig(deps.env ?? process.env);
    const poll = deps.lastSignerPoll?.() ?? null;
    const age = poll === null ? null : Date.now() - poll;
    return {
      source: "local",
      broadcastConfigured: config.live,
      signerQueueOpen: Boolean(deps.localSend),
      signerConnected: Boolean(deps.localSend) && age !== null && age >= 0 && age < 60_000,
      lastSignerPollAt: poll === null ? null : new Date(poll).toISOString(),
      killSwitch: config.killSwitch,
      enabledChains: [...config.enabledChainKeys],
      maxUsdPerTrade: config.maxUsdPerTrade,
      dailyUsdCap: config.dailyUsdCap,
      chainCaps: config.chainCaps,
    };
  }
  if (name === "caps") return runCaps(deps.env ?? process.env, capsToolRequest(args));
  if (name === "find_token") return findToken(loadEnvConfig(deps.env ?? process.env), parseFindToken(args), deps.fetchImpl);
  if (name === "verify_tx") {
    const env = deps.env ?? process.env;
    return verifyTx(loadEnvConfig(env), env, parseVerifyTx(args), deps.fetchImpl, deps.verifyTxReaders);
  }
  if (name === "ready") {
    const request = parseReadiness(args);
    const { runReadiness } = await import("./readiness-fix.js");
    return runReadiness(deps.env ?? process.env, request, { localSend: deps.localSend });
  }
  if (name === "perp") {
    const order = { kind: "perp" as const, ...perpOrderSchema.parse(args) };
    if (order.mode === "paper") {
      const env = deps.env ?? process.env;
      return paperPerp(order, paperPerpDeps(loadConfig(env), env, deps.fetchImpl));
    }
    if (!deps.localSend) return { kind: "perp", status: "skipped", reason: "a perp order needs whale-signer. set WHALE_SIGNER_KEYSTORE and run whale-signer serve" };
    return deps.localSend(order as LocalPerpOrder);
  }
  if (name === "perp_cancel") {
    const cancel = { kind: "perp_cancel" as const, ...perpCancelSchema.parse(args) };
    if (cancel.mode === "paper") {
      const env = deps.env ?? process.env;
      return paperPerpCancel(cancel, paperPerpDeps(loadConfig(env), env, deps.fetchImpl));
    }
    if (!deps.localSend) return { kind: "perp_cancel", status: "skipped", reason: "a perp cancel needs whale-signer. set WHALE_SIGNER_KEYSTORE and run whale-signer serve" };
    return deps.localSend(cancel as LocalPerpCancel);
  }
  if (name === "binance_perp") {
    const env = deps.env ?? process.env;
    return runBinancePerp(parseBinancePerp(args), binancePerpDepsFromConfig(loadConfig(env), deps.fetchImpl));
  }
  if (name === "bridge" && args.mode === "live") {
    const order = { kind: "bridge" as const, ...liveBridgeSchema.parse(args) };
    if (!deps.localSend) return bridgeNeedsSigner;
    return deps.localSend(order);
  }
  const execute = deps.runCommand ?? run;
  const command = commandFrom(name, args, Boolean(deps.localSend));
  if (deps.localSend && command.kind === "send_bitcoin") return deps.localSend(command);
  if (deps.localSend && (command.kind === "transfer" || command.kind === "swap") && command.mode === "live") return deps.localSend(command);
  if (command.kind === "transfer" || command.kind === "send_bitcoin" || (command.kind === "swap" && command.mode === "live")) return execute(command);
  const { commandDeps } = await import("./command-callers.js");
  return execute(command, commandDeps(process.env, command));
}

type JsonRpcRequest = { jsonrpc?: string; id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };

export function createHandler(deps: McpDeps) {
  return async (request: JsonRpcRequest): Promise<unknown> => {
    if (request.method === "initialize") {
      return { jsonrpc: "2.0", id: request.id ?? null, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "whale", version: createRequire(import.meta.url)("../../package.json").version } } };
    }
    if (request.method === "ping") return { jsonrpc: "2.0", id: request.id ?? null, result: {} };
    if (request.method === "tools/list") return { jsonrpc: "2.0", id: request.id ?? null, result: { tools: TOOLS } };
    if (request.method === "tools/call") {
      const name = request.params?.name ?? "";
      try {
        const value = await callTool(deps, name, request.params?.arguments ?? {});
        return { jsonrpc: "2.0", id: request.id ?? null, result: { content: [{ type: "text", text: JSON.stringify(value) }] } };
      } catch (error) {
        const { commandErrorText } = await import("./command-callers.js");
        return { jsonrpc: "2.0", id: request.id ?? null, result: { isError: true, content: [{ type: "text", text: commandErrorText(process.env, error) }] } };
      }
    }
    if (request.id === undefined) return null;
    return { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "method not found" } };
  };
}

// Without an agent key the forwarder uses the sign-in `whale login` stored, and starts one if there is none.
async function storedSignIn(gatewayUrl: string) {
  const [{ hostname }, { credentialsPath }, { oauthAuth }] = await Promise.all([import("node:os"), import("./login.js"), import("./stdio-oauth.js")]);
  const path = credentialsPath(process.env);
  process.stderr.write(`whale: WHALE_API_KEY is unset, so the forwarder signs in with ${path}\n`);
  return oauthAuth({ gatewayUrl, credentialsPath: path, deviceName: hostname().trim().slice(0, 64), log: (line) => process.stderr.write(line) });
}

export async function main(): Promise<void> {
  const deps: McpDeps = {
    executorUrl: process.env.EXECUTOR_URL ?? "http://127.0.0.1:8788",
    executorAuthToken: process.env.EXECUTOR_AUTH_TOKEN ?? process.env.AUTH_TOKEN ?? null,
  };
  const gatewayUrl = process.env.WHALE_GATEWAY_URL || undefined;
  const apiKey = process.env.WHALE_API_KEY || undefined;
  if (apiKey && !gatewayUrl) {
    process.stderr.write("whale: WHALE_API_KEY needs WHALE_GATEWAY_URL. Set both to use a hosted gateway, or neither to use local tools\n");
    process.exit(1);
  }
  const { apiKeyAuth, checkApiKey, createBridge, mcpEndpoint } = await import("./hosted-client.js");
  if (apiKey) {
    try {
      checkApiKey(apiKey);
    } catch {
      process.stderr.write("whale: WHALE_API_KEY must be one line of printable characters with no spaces\n");
      process.exit(1);
    }
  }
  if (gatewayUrl) {
    try {
      mcpEndpoint(gatewayUrl);
    } catch (error) {
      const reason = error instanceof TypeError ? "is not a URL" : "must be an https URL (http only for localhost) with no credentials, query, fragment, or API key in it";
      process.stderr.write(`whale: WHALE_GATEWAY_URL ${reason}\n`);
      process.exit(1);
    }
  }
  if (!gatewayUrl) {
    const { openLocalSignerSession, serveHint } = await import("./local-signer-session.js");
    const session = await openLocalSignerSession(process.env).catch((error: unknown) => {
      process.stderr.write(`whale: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
    if (session) {
      deps.localSend = session.send;
      deps.lastSignerPoll = session.lastPoll;
      process.stdin.once("end", () => void session.close());
      process.stderr.write(serveHint(session.queueUrl));
    }
  }
  const handle = gatewayUrl ? createBridge({ gatewayUrl, auth: apiKey ? apiKeyAuth(apiKey) : await storedSignIn(gatewayUrl) }) : createHandler(deps);
  let warm: Promise<unknown> | undefined;
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    void (async () => {
      if (!line.trim()) return;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        message = undefined;
      }
      if (typeof message !== "object" || message === null) {
        const error = message === undefined ? { code: -32700, message: "parse error" } : { code: -32600, message: "invalid request" };
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error })}\n`);
        return;
      }
      const reply = await handle(message as JsonRpcRequest);
      if (reply !== null) process.stdout.write(`${JSON.stringify(reply)}\n`);
      if (!gatewayUrl && (message as JsonRpcRequest).method === "tools/list") {
        warm ??= import("./command-callers.js").catch(() => undefined);
      }
    })();
  });
}

if ((process.argv[1] ?? "").endsWith("mcp-server.js")) await main();

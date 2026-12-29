import { chainByKey } from "./chains.js";
import { run, type Asset, type WalletCommand } from "./commands.js";
import type { LocalSend } from "./local-sends.js";
import { openLocalSignerSession, serveHint } from "./local-signer-session.js";
import { SMALLEST_UNIT, bridgeNeedsSigner, liveBridgeSchema, type LiveBridge } from "./schemas.js";

export type CliCommand = WalletCommand | LiveBridge;

function flag(argv: readonly string[], name: string): string | null {
  const index = argv.indexOf(name);
  if (index < 0) return null;
  return argv[index + 1] ?? null;
}

function asset(argv: readonly string[], prefix: string): Asset {
  const chainKey = flag(argv, `--${prefix}-chain`);
  const spec = chainKey ? chainByKey(chainKey) : undefined;
  if (!chainKey || !spec) throw new Error(`--${prefix}-chain must name a known chain`);
  const address = flag(argv, `--${prefix}-address`);
  const symbol = flag(argv, `--${prefix}-symbol`);
  if (!address || !symbol) throw new Error(`--${prefix}-address and --${prefix}-symbol are required`);
  const decimals = flag(argv, `--${prefix}-decimals`);
  return { chain: spec.chain, chainKey, address, symbol, decimals: decimals === null ? null : Number(decimals) };
}

export function parseCommand(argv: readonly string[]): CliCommand {
  const [kind, ...rest] = argv;
  if (kind === "quote" || kind === "swap") {
    const sellAmount = flag(rest, "--sell-amount");
    const slippage = flag(rest, "--slippage-bps");
    if (!sellAmount || slippage === null) throw new Error("--sell-amount and --slippage-bps are required");
    const shared = {
      sell: asset(rest, "sell"),
      buy: asset(rest, "buy"),
      sellAmount,
      slippageBps: Number(slippage),
    };
    if (kind === "quote") return { kind, ...shared, taker: flag(rest, "--taker") };
    const idempotencyKey = flag(rest, "--idempotency-key");
    if (!idempotencyKey) throw new Error("--idempotency-key is required");
    const live = rest.includes("--live");
    const paper = rest.includes("--paper");
    if (live && paper) throw new Error("pass --live or --paper, not both");
    if (!live && !paper) return { kind, ...shared, idempotencyKey, mode: "dry_run" };
    if (paper && !rest.includes("--notional-usd")) return { kind, ...shared, idempotencyKey, mode: "paper" };
    const notional = flag(rest, "--notional-usd");
    const notionalUsd = notional === null ? Number.NaN : Number(notional);
    if (!(notionalUsd > 0) || !Number.isFinite(notionalUsd)) throw new Error("--notional-usd must be a positive number");
    return { kind, ...shared, idempotencyKey, mode: paper ? "paper" : "live", notionalUsd };
  }
  if (kind === "balance") {
    const chainKey = flag(rest, "--chain");
    const address = flag(rest, "--address");
    if (!chainKey || !address) throw new Error("--chain and --address are required");
    return { kind, chainKey, address };
  }
  if (kind === "perp-positions") return { kind: "perp_positions" };
  if (kind === "portfolio") return { kind: "portfolio" };
  if (kind === "transfer") {
    const idempotencyKey = flag(rest, "--idempotency-key");
    const to = flag(rest, "--to");
    const amount = flag(rest, "--amount");
    if (!idempotencyKey || !to || !amount) throw new Error("--idempotency-key, --to, and --amount are required");
    return { kind, idempotencyKey, asset: asset(rest, "asset"), to, amount, mode: rest.includes("--live") ? "live" : "dry_run" };
  }
  if (kind === "bridge") {
    const fromChainKey = flag(rest, "--from-chain");
    const toChainKey = flag(rest, "--to-chain");
    const asset = flag(rest, "--asset");
    const toAsset = flag(rest, "--to-asset");
    if (rest.includes("--to-asset") && (!toAsset || toAsset.startsWith("--"))) throw new Error("--to-asset needs a destination symbol");
    const amount = flag(rest, "--amount");
    const to = flag(rest, "--to");
    if (!fromChainKey || !toChainKey || !asset || !amount || !to) throw new Error("--from-chain, --to-chain, --asset, --amount, and --to are required");
    if (!chainByKey(fromChainKey)) throw new Error("--from-chain must name a known chain");
    if (!chainByKey(toChainKey)) throw new Error("--to-chain must name a known chain");
    if (!SMALLEST_UNIT.test(amount)) throw new Error("--amount must be a positive whole number in the asset's smallest unit");
    const request = { fromChainKey, destination: { chainKey: toChainKey, address: to }, asset, ...(toAsset ? { toAsset } : {}), amount };
    if (!rest.includes("--live")) return { kind, ...request };
    const idempotencyKey = flag(rest, "--idempotency-key");
    if (!idempotencyKey) throw new Error("--idempotency-key is required with --live");
    return { kind, ...liveBridgeSchema.parse({ ...request, idempotencyKey, mode: "live" }) };
  }
  throw new Error("usage: quote | swap | bridge | balance | portfolio | find-token | verify-tx | perp-positions | transfer | caps | ready | login | logout | whoami");
}

export function readyArgs(argv: readonly string[]) {
  const decimals = flag(argv, "--asset-decimals");
  const buyAddress = flag(argv, "--buy-address");
  const buySymbol = flag(argv, "--buy-symbol");
  const buyDecimals = flag(argv, "--buy-decimals");
  const quotedAtMs = flag(argv, "--quoted-at-ms");
  const slippageBps = flag(argv, "--slippage-bps");
  const optional = (name: string) => flag(argv, name) ?? undefined;
  const buyAsset =
    buyAddress !== null || buySymbol !== null || buyDecimals !== null
      ? { address: buyAddress, symbol: buySymbol, decimals: buyDecimals === null ? null : Number(buyDecimals) }
      : undefined;
  return {
    operation: flag(argv, "--operation"),
    chainKey: flag(argv, "--chain"),
    asset: { address: flag(argv, "--asset-address"), symbol: flag(argv, "--asset-symbol"), decimals: decimals === null ? null : Number(decimals) },
    amount: flag(argv, "--amount"),
    to: optional("--to"),
    toChainKey: optional("--to-chain"),
    toAsset: optional("--to-asset"),
    router: optional("--router"),
    quotedAtMs: quotedAtMs === null ? undefined : Number(quotedAtMs),
    buyAsset,
    slippageBps: slippageBps === null ? undefined : Number(slippageBps),
    fix: argv.includes("--fix"),
  };
}

export function findTokenArgs(argv: readonly string[]) {
  return { chainKey: flag(argv, "--chain"), symbol: flag(argv, "--symbol") };
}

export function verifyTxArgs(argv: readonly string[]) {
  const address = flag(argv, "--address");
  return { chainKey: flag(argv, "--chain"), tx: flag(argv, "--tx"), ...(address ? { address } : {}) };
}

type CliLiveSend = Exclude<LocalSend, { kind: "send_bitcoin" | "perp" | "approve" }>;

function liveSend(command: CliCommand): CliLiveSend | null {
  if (command.kind === "bridge") return "mode" in command ? command : null;
  if (command.kind === "swap" && command.mode === "live") return command;
  if (command.kind === "transfer" && command.mode === "live") return command;
  return null;
}

export async function liveSendFromCli(order: CliLiveSend, env: NodeJS.ProcessEnv, log: (line: string) => void, open = openLocalSignerSession): Promise<unknown> {
  const session = await open(env);
  if (!session) return order.kind === "bridge" ? bridgeNeedsSigner : { kind: order.kind, status: "skipped", reason: `a live ${order.kind} needs whale-signer. set WHALE_SIGNER_KEYSTORE and run whale-signer serve` };
  log(serveHint(session.queueUrl));
  try {
    return await session.send(order);
  } finally {
    await session.close();
  }
}

async function depsFor(command: WalletCommand) {
  if (command.kind === "transfer") return {};
  const { commandDeps } = await import("./command-callers.js");
  return commandDeps(process.env, command);
}

function runJsonSubcommand(name: string, usage: string, task: () => Promise<unknown>): void {
  task()
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch(async (error: unknown) => {
      const { commandErrorText } = await import("./command-callers.js");
      console.error(`whale ${name}: ${commandErrorText(process.env, error)}. usage: ${usage}`);
      process.exit(1);
    });
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("cli.js") && process.argv[2] === "caps") {
  import("./caps-command.js")
    .then(({ parseCapsArgs, runCaps }) => process.stdout.write(`${JSON.stringify(runCaps(process.env, parseCapsArgs(process.argv.slice(3))), null, 2)}\n`))
    .catch((error: unknown) => {
      console.error(`whale caps: ${error instanceof Error ? error.message : "failed"}`);
      process.exit(1);
    });
} else if (entry.endsWith("cli.js") && process.argv[2] === "ready") {
  runJsonSubcommand(
    "ready",
    "ready --operation swap|transfer|bridge --chain <chain> --asset-address <address> --asset-symbol <symbol> [--asset-decimals <n>] --amount <smallest unit> [--to <address>] [--to-chain <chain>] [--to-asset <symbol>] [--router <address>] [--quoted-at-ms <ms>] [--buy-address <address> --buy-symbol <symbol> [--buy-decimals <n>]] [--slippage-bps <bps>] [--fix]",
    async () => {
      const [{ parseReadiness }, { runReadiness }] = await Promise.all([import("./readiness.js"), import("./readiness-fix.js")]);
      const request = parseReadiness(readyArgs(process.argv.slice(3)));
      const localSend = request.fix
        ? async (command: LocalSend) => {
            const session = await openLocalSignerSession(process.env);
            if (!session) throw new Error("whale-signer session is not available");
            process.stderr.write(serveHint(session.queueUrl));
            try {
              return await session.send(command);
            } finally {
              await session.close();
            }
          }
        : undefined;
      return runReadiness(process.env, request, localSend ? { localSend } : {});
    },
  );
} else if (entry.endsWith("cli.js") && process.argv[2] === "find-token") {
  runJsonSubcommand("find-token", "find-token --chain <chain> --symbol <symbol>", async () => {
    const [{ findToken, parseFindToken }, { loadEnvConfig }] = await Promise.all([import("./find-token.js"), import("./config/load.js")]);
    return findToken(loadEnvConfig(process.env), parseFindToken(findTokenArgs(process.argv.slice(3))));
  });
} else if (entry.endsWith("cli.js") && process.argv[2] === "verify-tx") {
  runJsonSubcommand("verify-tx", "verify-tx --chain <chain> --tx <hash-or-signature> [--address <address>]", async () => {
    const [{ verifyTx, parseVerifyTx }, { loadEnvConfig }] = await Promise.all([import("./verify-tx.js"), import("./config/load.js")]);
    return verifyTx(loadEnvConfig(process.env), process.env, parseVerifyTx(verifyTxArgs(process.argv.slice(3))));
  });
} else if (entry.endsWith("cli.js") && process.argv[2] === "login") {
  import("./login.js")
    .then(({ main }) => main(process.argv.slice(3), process.env))
    .catch((error: unknown) => {
      console.error(`whale login: ${error instanceof Error ? error.message : "failed"}`);
      process.exit(1);
    });
} else if (entry.endsWith("cli.js") && process.argv[2] === "logout") {
  import("./login.js")
    .then(({ logoutMain }) => logoutMain(process.env))
    .catch((error: unknown) => {
      console.error(`whale logout: ${error instanceof Error ? error.message : "failed"}`);
      process.exit(1);
    });
} else if (entry.endsWith("cli.js") && process.argv[2] === "whoami") {
  import("./login.js")
    .then(({ whoamiMain }) => whoamiMain(process.env))
    .catch((error: unknown) => {
      console.error(`whale whoami: ${error instanceof Error ? error.message : "failed"}`);
      process.exit(1);
    });
} else if (entry.endsWith("cli.js")) {
  let command: CliCommand;
  try {
    command = parseCommand(process.argv.slice(2));
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : "command failed");
    process.exit(1);
  }
  const parsed = command;
  const order = liveSend(parsed);
  const pending = order ? liveSendFromCli(order, process.env, (line) => process.stderr.write(line)) : depsFor(parsed).then((deps) => run(parsed, deps));
  pending
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch(async (error: unknown) => {
      const { commandErrorText } = await import("./command-callers.js");
      console.error(commandErrorText(process.env, error));
      process.exit(1);
    });
}

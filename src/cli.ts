import { chainByKey } from "./chains.js";
import { run, type Asset, type WalletCommand, type WalletResult } from "./commands.js";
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
    const notional = flag(rest, "--notional-usd");
    const notionalUsd = notional === null ? Number.NaN : Number(notional);
    if (!(notionalUsd > 0) || !Number.isFinite(notionalUsd)) throw new Error("--notional-usd must be a positive number");
    return { kind, ...shared, idempotencyKey, mode: live ? "live" : "paper", notionalUsd };
  }
  if (kind === "balance") {
    const chainKey = flag(rest, "--chain");
    const address = flag(rest, "--address");
    if (!chainKey || !address) throw new Error("--chain and --address are required");
    return { kind, chainKey, address };
  }
  if (kind === "perp-positions") return { kind: "perp_positions" };
  if (kind === "transfer") {
    const idempotencyKey = flag(rest, "--idempotency-key");
    const to = flag(rest, "--to");
    const amount = flag(rest, "--amount");
    if (!idempotencyKey || !to || !amount) throw new Error("--idempotency-key, --to, and --amount are required");
    return { kind, idempotencyKey, asset: asset(rest, "asset"), to, amount, mode: "dry_run" };
  }
  if (kind === "bridge") {
    const fromChainKey = flag(rest, "--from-chain");
    const toChainKey = flag(rest, "--to-chain");
    const asset = flag(rest, "--asset");
    const amount = flag(rest, "--amount");
    const to = flag(rest, "--to");
    if (!fromChainKey || !toChainKey || !asset || !amount || !to) throw new Error("--from-chain, --to-chain, --asset, --amount, and --to are required");
    if (!chainByKey(fromChainKey)) throw new Error("--from-chain must name a known chain");
    if (!chainByKey(toChainKey)) throw new Error("--to-chain must name a known chain");
    if (!SMALLEST_UNIT.test(amount)) throw new Error("--amount must be a positive whole number in the asset's smallest unit");
    const request = { fromChainKey, destination: { chainKey: toChainKey, address: to }, asset, amount };
    if (!rest.includes("--live")) return { kind, ...request };
    const idempotencyKey = flag(rest, "--idempotency-key");
    if (!idempotencyKey) throw new Error("--idempotency-key is required with --live");
    return { kind, ...liveBridgeSchema.parse({ ...request, idempotencyKey, mode: "live" }) };
  }
  throw new Error("usage: quote | swap | bridge | balance | perp-positions | transfer | caps | paper | login");
}

function liveSwapSkipped(command: Extract<WalletCommand, { kind: "swap"; mode: "live" }>): WalletResult {
  return {
    kind: "swap",
    report: {
      idempotencyKey: command.idempotencyKey,
      mode: "live",
      decision: "skipped",
      reason: "WHALE_BROADCAST is unset, so this live swap was skipped",
      venue: command.buy.chainKey,
      route: null,
      latency: { alertReceivedMs: Date.now() },
    },
  };
}

export async function liveBridgeFromCli(order: LiveBridge, env: NodeJS.ProcessEnv, log: (line: string) => void, open = openLocalSignerSession): Promise<unknown> {
  const session = await open(env);
  if (!session) return bridgeNeedsSigner;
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

const entry = process.argv[1] ?? "";
if (entry.endsWith("cli.js") && process.argv[2] === "caps") {
  import("./caps-command.js")
    .then(({ parseCapsArgs, runCaps }) => process.stdout.write(`${JSON.stringify(runCaps(process.env, parseCapsArgs(process.argv.slice(3))), null, 2)}\n`))
    .catch((error: unknown) => {
      console.error(`whale caps: ${error instanceof Error ? error.message : "failed"}`);
      process.exit(1);
    });
} else if (entry.endsWith("cli.js") && process.argv[2] === "paper") {
  import("./paper.js")
    .then(({ runPaper }) => process.stdout.write(`${JSON.stringify(runPaper(process.env, process.argv.slice(3)), null, 2)}\n`))
    .catch((error: unknown) => {
      console.error(`whale paper: ${error instanceof Error ? error.message : "failed"}`);
      process.exit(1);
    });
} else if (entry.endsWith("cli.js") && process.argv[2] === "login") {
  import("./login.js")
    .then(({ main }) => main(process.argv.slice(3), process.env))
    .catch((error: unknown) => {
      console.error(`whale login: ${error instanceof Error ? error.message : "failed"}`);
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
  if (command.kind === "swap" && command.mode === "live" && process.env.WHALE_BROADCAST !== "true") {
    process.stdout.write(`${JSON.stringify(liveSwapSkipped(command))}\n`);
  } else {
    const parsed = command;
    const pending = parsed.kind === "bridge" && "mode" in parsed ? liveBridgeFromCli(parsed, process.env, (line) => process.stderr.write(line)) : depsFor(parsed).then((deps) => run(parsed, deps));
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
}

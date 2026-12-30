import { portfolioPrices } from "../command-callers.js";
import { hostedBalance } from "./hosted-balance.js";
import { loadEnvConfig } from "../config.js";
import type { HostedRead } from "../hosted-commands.js";
import { readPerpAccount } from "../perp-state.js";
import { pricePortfolio, readChain } from "../portfolio.js";
import { verifyTx } from "../verify-tx.js";

export async function hostedRead(command: HostedRead, env: NodeJS.ProcessEnv = process.env) {
  const config = loadEnvConfig(env);
  if (command.kind === "verify_tx") {
    const { chainKey, address } = command.input;
    if (!address) return { kind: command.kind, status: "skipped", reason: "no address configured on this chain" } as const;
    if (!config.rpcUrlsByChainKey[chainKey]?.length) return { kind: command.kind, status: "skipped", reason: `no RPC configured for ${chainKey}` } as const;
    return verifyTx(config, {}, command.input);
  }
  if (command.kind === "perp_positions") {
    if (!command.address) return { kind: command.kind, status: "skipped", reason: "no Hyperliquid account address configured for this wallet" } as const;
    return { kind: command.kind, account: await readPerpAccount(config.hyperliquidUrl, command.address) } as const;
  }
  const reads = await Promise.all(command.accounts.map(({ chainKey, address, tokens }) =>
    readChain(chainKey, address, (key, owner) => hostedBalance(env, key, owner, tokens)),
  ));
  return pricePortfolio(reads, (holdings) => portfolioPrices(config, holdings));
}

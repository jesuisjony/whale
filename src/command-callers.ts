import { erc20Abi, formatUnits, type Address } from "viem";
import { esploraIndexer } from "./bitcoin/esplora.js";
import { bitcoinBalance, bitcoinWalletView, btcUsd } from "./bitcoin/read.js";
import { BITCOIN_KEY, bitcoinWallet } from "./bitcoin/wallet.js";
import { chainByKey, quoteAssetOf, QUOTE_ASSETS, type ChainSpec } from "./chains.js";
import { chooseLargestOutput, chooseSignableQuote, fetchBridgeQuotes } from "./aggregators.js";
import { quoteHop } from "./clients.js";
import type { Asset, BitcoinWalletView, CommandDeps, QuoteResult, WalletCommand } from "./commands.js";
import { configSecrets, loadConfig, rpcLists, splitList, type AppConfig } from "./config.js";
import type { ExecutionReport, Holding, SwapIntent } from "./domain.js";
import { DelayedTransfer } from "./spot-outcome.js";
import { readPerpAccount } from "./perp-state.js";
import { readPortfolio, type PortfolioResult } from "./portfolio.js";
import type { PriceOf } from "./prices.js";
import { bridgeLimits, chainAddresses, type BridgePolicy } from "./rebalance.js";
import { redactError, urlSecretForms } from "./redact.js";
import { evmReadClient, solanaConnection } from "./rpc.js";
import { NATIVE_ADDRESS } from "./broadcast/shared.js";
import { WSOL_MINT } from "./signing-policy/constants.js";
import { readErc20Decimals, resolveTokenDecimals } from "./token-decimals.js";
import { holdingOf, isNativeAsset, usdPrices } from "./usd-prices.js";
import { keystorePublic, whaleSignerEvmAddress } from "./whale-signer.js";

const SPL_TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"] as const;
export const QUOTE_KEY_NAMES = ["ZEROX_API_KEY", "JUPITER_API_KEY", "LIFI_API_KEY", "ONEINCH_API_KEY", "OKX_API_KEY"] as const;

export function quoteProviderConfigured(env: NodeJS.ProcessEnv): boolean {
  return QUOTE_KEY_NAMES.some((name) => {
    const value = env[name];
    return typeof value === "string" && value.trim().length > 0;
  });
}

async function quoteWithHop(env: NodeJS.ProcessEnv, command: Extract<WalletCommand, { kind: "quote" }>): Promise<QuoteResult> {
  const config = loadConfig(env);
  const hop = await quoteHop(
    config,
    {
      sellAddress: command.sell.address,
      buyAddress: command.buy.address,
      sellAmount: command.sellAmount,
      chain: command.sell.chain,
      ...(command.sell.decimals === null ? {} : { sellDecimals: command.sell.decimals }),
      taker: command.taker,
      slippageBps: command.slippageBps,
    },
    null,
    fetch,
    command.purpose === "price" ? chooseLargestOutput : chooseSignableQuote,
  );
  if (hop.rejection) return { kind: "none", reason: hop.rejection, buyAmount: "0" };
  if (hop.buyAmount === "" || hop.buyAmount === "0") return null;
  return {
    planId: hop.provider ?? "hop",
    kind: "aggregator",
    hops: [`${command.sell.symbol}->${command.buy.symbol}`],
    priceImpactPct: hop.priceImpactPct,
    feeUsd: hop.feeUsd,
    buyAmount: hop.buyAmount,
    ...(hop.provider ? { provider: hop.provider } : {}),
    ...(hop.gasUsd !== undefined ? { gasUsd: hop.gasUsd } : {}),
    ...(hop.netOutputUsd !== undefined ? { netOutputUsd: hop.netOutputUsd } : {}),
    ...(hop.signable !== undefined ? { signable: hop.signable } : {}),
    ...(hop.note ? { note: hop.note } : {}),
    chain: command.sell.chain,
    chainKey: command.sell.chainKey,
  };
}

export async function readEvmBalances(
  { key: chainKey, nativeSymbol }: ChainSpec,
  address: string,
  tokens: readonly string[],
  balance: (token?: string) => Promise<bigint | null>,
  tokenDecimals: (token: string) => Promise<number | null>,
) {
  const extra = [...new Set(tokens.map((token) => token.toLowerCase()))].filter((token) => !quoteAssetOf(QUOTE_ASSETS, chainKey, token));
  const assets = [
    { symbol: nativeSymbol, decimals: 18, native: true as const },
    ...(QUOTE_ASSETS[chainKey] ?? []).map(({ symbol, decimals, address: tokenAddress }) => ({ symbol, decimals, tokenAddress, native: false as const })),
    ...extra.map((tokenAddress) => ({ symbol: tokenAddress, tokenAddress, decimals: null, native: false as const })),
  ];
  const balances = await Promise.all(assets.map(async (asset) => {
    const raw = await balance(asset.native ? undefined : asset.tokenAddress);
    if (raw === null) return null;
    const decimals = asset.decimals ?? await tokenDecimals(asset.tokenAddress);
    if (decimals === null) return null;
    return { ...asset, decimals, address, chainKey, raw: raw.toString(), amount: Number(formatUnits(raw, decimals)), usd: 0 };
  }));
  const holdings = balances.filter((balance) => balance !== null);
  const failedTokens = assets.flatMap((asset, index) => !asset.native && !balances[index] ? [asset.tokenAddress] : []);
  return holdings.length ? { holdings, ...(failedTokens.length ? { failedTokens } : {}) } : { holdings: [], reason: `the ${chainKey} RPC did not return a balance` };
}

export async function readAddressBalance(
  env: NodeJS.ProcessEnv,
  chainKey: string,
  address: string,
  tokens: readonly string[] = [],
): Promise<{ holdings: Holding[]; reason?: string; failedTokens?: string[] }> {
  if (chainKey === BITCOIN_KEY) {
    const bitcoin = loadConfig(env).bitcoin;
    return bitcoin ? bitcoinBalance(esploraIndexer(bitcoin.esploraUrl), address, bitcoin.network) : { holdings: [], reason: "BITCOIN_NETWORK is unset, so Bitcoin is off" };
  }
  const spec = chainByKey(chainKey);
  if (!spec) return { holdings: [], reason: `unknown chain ${chainKey}` };
  if (splitList(env.DISABLED_CHAINS).includes(chainKey)) return { holdings: [], reason: `${chainKey} is disabled` };
  const urls = rpcLists(env)[chainKey];
  const url = urls?.[0];
  if (!url) return { holdings: [], reason: `${spec.rpcEnv} is unset` };
  const unread = { holdings: [], reason: `the ${chainKey} RPC did not return a balance` };
  if (spec.chain.kind === "evm") {
    const client = evmReadClient(spec.chain.chainId, urls);
    const owner = address as Address;
    const chainId = spec.chain.chainId;
    return readEvmBalances(spec, address, tokens,
      (token) => (token === undefined
        ? client.getBalance({ address: owner })
        : client.readContract({ address: token as Address, abi: erc20Abi, functionName: "balanceOf", args: [owner] })
      ).catch(() => null),
      (token) => readErc20Decimals(chainId, url, token),
    );
  }
  if (spec.chain.kind === "solana") {
    const { PublicKey } = await import("@solana/web3.js");
    const connection = solanaConnection(url);
    const owner = new PublicKey(address);
    const read = await Promise.all([
      connection.getBalance(owner),
      Promise.all(SPL_TOKEN_PROGRAMS.map((programId) => connection.getParsedTokenAccountsByOwner(owner, { programId: new PublicKey(programId) }))),
    ]).catch(() => null);
    if (read === null) return unread;
    const [lamports, programs] = read;
    const tokens = new Map<string, { raw: bigint; decimals: number }>();
    for (const { value } of programs) {
      for (const { account } of value) {
        const info = account.data.parsed?.info as { mint?: unknown; tokenAmount?: { amount?: unknown; decimals?: unknown } } | undefined;
        const mint = info?.mint;
        const amount = info?.tokenAmount?.amount;
        const decimals = info?.tokenAmount?.decimals;
        if (typeof mint !== "string" || typeof amount !== "string" || !/^\d+$/.test(amount)) return unread;
        if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return unread;
        const known = tokens.get(mint);
        if (known && known.decimals !== decimals) return unread;
        tokens.set(mint, { raw: (known?.raw ?? 0n) + BigInt(amount), decimals });
      }
    }
    return {
      holdings: [
        {
          symbol: spec.nativeSymbol,
          address,
          amount: lamports / 1_000_000_000,
          raw: String(lamports),
          usd: 0,
          native: true,
          decimals: 9,
          chainKey,
        },
        ...[...tokens]
          .filter(([, { raw }]) => raw > 0n)
          .map(([mint, { raw, decimals }]) => ({
            symbol: mint,
            address,
            amount: Number(formatUnits(raw, decimals)),
            raw: raw.toString(),
            usd: 0,
            native: false,
            decimals,
            chainKey,
          })),
      ],
    };
  }
  return { holdings: [], reason: `${chainKey} has no address balance read` };
}

export async function readBitcoinWallet(env: NodeJS.ProcessEnv): Promise<BitcoinWalletView | { kind: "bitcoin_wallet"; status: "skipped"; reason: string }> {
  const skip = (reason: string) => ({ kind: "bitcoin_wallet" as const, status: "skipped" as const, reason });
  const config = loadConfig(env);
  if (!config.bitcoin) return skip("BITCOIN_NETWORK is unset, so Bitcoin is off");
  const keystore = env.WHALE_SIGNER_KEYSTORE?.trim();
  if (!keystore) return skip("set WHALE_SIGNER_KEYSTORE to a whale-signer keystore with a bitcoinPublicKey");
  const keys = keystorePublic(keystore);
  if (!keys.bitcoinPublicKey) return skip("the whale-signer keystore has no bitcoinPublicKey");
  return bitcoinWalletView(config, bitcoinWallet(keys.bitcoinPublicKey, keys.evmAddress, config.bitcoin.network), esploraIndexer(config.bitcoin.esploraUrl));
}

export async function portfolioPrices(config: AppConfig, holdings: readonly Holding[]): Promise<PriceOf> {
  const assets = holdings.flatMap((holding) => {
    const spec = holding.chainKey ? chainByKey(holding.chainKey) : undefined;
    if (!spec) return [];
    const address = holding.native ? (spec.chain.kind === "solana" ? WSOL_MINT : NATIVE_ADDRESS) : holding.address;
    return [{ chain: spec.chain, chainKey: spec.key, address, symbol: holding.symbol, decimals: holding.decimals ?? null }];
  });
  const [tokens, btc] = await Promise.all([usdPrices(config, assets), holdings.some((holding) => holding.chainKey === BITCOIN_KEY) ? btcUsd(config) : null]);
  return (holding) => (holding.chainKey === BITCOIN_KEY ? btc : tokens(holding));
}

export async function readWalletPortfolio(env: NodeJS.ProcessEnv): Promise<PortfolioResult> {
  const config = loadConfig(env);
  const keystore = env.WHALE_SIGNER_KEYSTORE?.trim();
  const keys = keystore ? keystorePublic(keystore) : null;
  const wallet = { evm: keys?.evmAddress ?? (env.TURNKEY_EVM_ADDRESS?.trim() || null), solana: keys?.solanaAddress ?? (env.TURNKEY_SOLANA_ADDRESS?.trim() || null) };
  return readPortfolio([...config.enabledChainKeys], wallet, {
    balance: (chainKey, address) => readAddressBalance(env, chainKey, address),
    bitcoin: config.bitcoin ? () => readBitcoinWallet(env) : null,
    prices: (holdings) => portfolioPrices(config, holdings),
  });
}

async function postIntent(env: NodeJS.ProcessEnv, intent: SwapIntent): Promise<ExecutionReport> {
  const base = (env.EXECUTOR_URL ?? "http://127.0.0.1:8788").replace(/\/$/, "");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.EXECUTOR_AUTH_TOKEN) headers.authorization = `Bearer ${env.EXECUTOR_AUTH_TOKEN}`;
  const response = await fetch(`${base}/execute`, { method: "POST", headers, body: JSON.stringify(intent) });
  if (!response.ok) throw new Error(`executor rejected the swap (${response.status})`);
  return (await response.json()) as ExecutionReport;
}

export function bridgePolicy(env: NodeJS.ProcessEnv, config: AppConfig, extraSenders: readonly string[] = [], fetchImpl: typeof fetch = fetch): BridgePolicy {
  const hotWallets = [...extraSenders, env.TURNKEY_EVM_ADDRESS, env.TURNKEY_SOLANA_ADDRESS].flatMap((address) => (address?.trim() ? [address.trim()] : []));
  return {
    ...bridgeLimits(config, fetchImpl),
    allowlist: chainAddresses(config.enabledChainKeys, config.withdrawAllowlist),
    senders: chainAddresses(config.enabledChainKeys, hotWallets),
  };
}

export function commandDeps(env: NodeJS.ProcessEnv, command: WalletCommand, fetchImpl: typeof fetch = fetch): CommandDeps {
  if (command.kind === "bridge") {
    const config = loadConfig(env);
    return { bridge: { policy: bridgePolicy(env, config, [], fetchImpl), quotes: (route) => fetchBridgeQuotes(config, route, fetchImpl, "plan") } };
  }
  if (command.kind === "quote") return { quote: (item) => quoteWithHop(env, item) };
  if (command.kind === "bitcoin_wallet") return { readBitcoinWallet: () => readBitcoinWallet(env) };
  if (command.kind === "portfolio") return { readPortfolio: () => readWalletPortfolio(env) };
  if (command.kind === "balance") return { readBalance: (chainKey, address) => readAddressBalance(env, chainKey, address) };
  if (command.kind === "perp_positions") {
    const config = loadConfig(env);
    const account = config.hyperliquidAccount?.trim() || whaleSignerEvmAddress(env);
    return account ? { readPerpAccount: () => readPerpAccount(config.hyperliquidUrl, account, fetchImpl) } : {};
  }
  if (command.kind === "swap" && command.mode !== "live") {
    const config = loadConfig(env);
    const swapLimits = { enabledChainKeys: config.enabledChainKeys, maxSlippageBps: config.maxSlippageBps, executionReserveBps: config.minExecutionSlippageBps ?? 0 };
    const paperSell = async (asset: Asset) => {
      const decimals = isNativeAsset(asset)
        ? (asset.chain.kind === "solana" ? 9 : 18)
        : await resolveTokenDecimals(asset.chainKey, asset.address, asset.chain, config.rpcByChainKey[asset.chainKey]);
      const price = command.mode === "paper" && command.notionalUsd !== undefined ? (await usdPrices(config, [asset]))(holdingOf(asset)) : null;
      return { decimals, price };
    };
    return { swapLimits, paperSell, quote: (item) => quoteWithHop(env, item) };
  }
  if (command.kind === "swap" && command.mode === "live" && env.WHALE_BROADCAST === "true") return { execute: (intent) => postIntent(env, intent) };
  return {};
}

export function commandErrorText(env: NodeJS.ProcessEnv, error: unknown): string {
  let secrets: string[];
  try {
    secrets = configSecrets(loadConfig(env));
  } catch {
    secrets = Object.values(rpcLists(env)).flat().flatMap(urlSecretForms);
  }
  const message = redactError(error, secrets);
  return error instanceof DelayedTransfer ? JSON.stringify({ error: message, outcome: error.outcome }) : message;
}

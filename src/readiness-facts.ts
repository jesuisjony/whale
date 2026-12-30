import { PublicKey } from "@solana/web3.js";
import type { Hex } from "viem";
import { viemBridgeReads } from "./bridge/execute.js";
import { BRIDGE_SCOPE } from "./bridge/spend.js";
import { defaultIo, digits, NATIVE_ADDRESS, rpcsFor } from "./broadcast/shared.js";
import { capsPath, capsReport, readCaps, withCaps } from "./caps.js";
import { addressKey, chainByKey } from "./chains.js";
import type { Asset } from "./commands.js";
import { liveSwapBlock, loadEnvConfig, withdrawListed, type AppConfig } from "./config.js";
import type { PriceOf } from "./prices.js";
import { assess, verdict, type CapLimit, type CapName, type ChainBlock, type Readiness, type ReadinessFacts, type ReadinessRequest, type WalletFacts } from "./readiness.js";
import { bridgeValuation, chainAddresses, listed } from "./rebalance.js";
import { sellBaseUnits } from "./routing.js";
import { firstOk, solanaConnection } from "./rpc.js";
import { routersForChain, WSOL_MINT } from "./signing-policy.js";
import { bridgeSpenders } from "./signing-policy/bridge-terms.js";
import { fileSpendRows } from "./spend-file.js";
import { spendDay, spendTotals, type SpendRow } from "./spend.js";
import { sendBlock, supportTierFor } from "./support.js";
import { checkedDecimals, resolveTokenDecimals } from "./token-decimals.js";
import { holdingOf, isNativeAsset, usdPrices } from "./usd-prices.js";
import { whaleSignerSetup, type WhaleSignerSetup } from "./whale-signer.js";

export type ReadinessReaders = {
  balance(chainKey: string, token: string, owner: string): Promise<bigint | null>;
  allowance(chainKey: string, token: string, owner: string, spender: string): Promise<bigint | null>;
  decimals(chainKey: string, token: string): Promise<number | null>;
  prices(config: AppConfig, assets: readonly Asset[]): Promise<PriceOf>;
};

export function rpcReaders(config: AppConfig): ReadinessReaders {
  const io = defaultIo(config);
  return {
    async balance(chainKey, token, owner) {
      const chain = chainByKey(chainKey)?.chain;
      const rpcs = rpcsFor(config, chainKey);
      if (!chain || rpcs.length === 0) return null;
      if (chain.kind === "evm") return io.evm(chain.chainId, rpcs).balance(token, owner as Hex);
      if (chain.kind !== "solana") return null;
      if (token === WSOL_MINT) return io.solana(rpcs).lamports(owner);
      const accounts = await firstOk(rpcs.map((rpc) => () => solanaConnection(rpc).getParsedTokenAccountsByOwner(new PublicKey(owner), { mint: new PublicKey(token) })));
      return accounts.value.reduce((sum, { account }) => sum + (digits(account.data.parsed?.info?.tokenAmount?.amount) ?? 0n), 0n);
    },
    async allowance(chainKey, token, owner, spender) {
      const chain = chainByKey(chainKey)?.chain;
      const rpcs = rpcsFor(config, chainKey);
      if (chain?.kind !== "evm" || rpcs.length === 0) return null;
      return viemBridgeReads(chain.chainId, rpcs).allowance(token as Hex, owner as Hex, spender as Hex);
    },
    async decimals(chainKey, token) {
      const spec = chainByKey(chainKey);
      return spec ? resolveTokenDecimals(chainKey, token, spec.chain, rpcsFor(config, chainKey)[0]) : null;
    },
    prices: usdPrices,
  };
}

function signerSetup(env: NodeJS.ProcessEnv): WhaleSignerSetup | null | "unreadable" {
  try {
    return whaleSignerSetup(env);
  } catch {
    return "unreadable";
  }
}

function chainBlock(config: AppConfig, chainKey: string, sends: boolean): ChainBlock | null {
  if (sendBlock("live", (key) => supportTierFor(config.supportByChain, key), chainKey, config.enabledChainKeys, false) !== null) return config.enabledChainKeys.has(chainKey) ? "not_live" : "disabled";
  if (sends && chainByKey(chainKey)?.chain.kind !== "hypercore" && rpcsFor(config, chainKey).length === 0) return "no_rpc";
  return null;
}

function spendRows(file: string): Map<string, SpendRow> {
  try {
    return fileSpendRows(file).read();
  } catch {
    throw new Error("the whale-signer spend file beside the keystore cannot be read");
  }
}

type Priced = { decimals: number; usd: number | null; missingDestinationPrice?: string };

async function priced(request: ReadinessRequest, config: AppConfig, read: ReadinessReaders, native: boolean): Promise<Priced> {
  const { chain, asset, amount, toChain } = request;
  if (toChain) {
    const value = await bridgeValuation(
      { fromChainKey: chain.key, destination: { chainKey: toChain.key, address: request.to ?? "" }, asset: asset.symbol, toAsset: request.toAsset, amount: amount.toString() },
      { assets: config.quoteAssets, prices: (assets) => read.prices(config, assets) },
    );
    if (value.error !== undefined) throw new Error(value.error);
    const { sell, buy, amountInUsd, buyPriceUsd } = value;
    const validSource = native ? sell.symbol === "ETH" : addressKey(chain.key, sell.address) === addressKey(chain.key, asset.address);
    if (chain.chain.kind !== "evm" || !validSource) throw new Error("invalid bridge source");
    return { decimals: sell.decimals, usd: amountInUsd, missingDestinationPrice: buy.symbol !== sell.symbol && buyPriceUsd === null ? buy.symbol : undefined };
  }
  const decimals = native ? (chain.chain.kind === "solana" ? 9 : 18) : await checkedDecimals(asset.symbol, asset.decimals, () => read.decimals(chain.key, asset.address));
  if (typeof decimals === "string") throw new Error(decimals);
  const full: Asset = { chain: chain.chain, chainKey: chain.key, address: asset.address, symbol: asset.symbol, decimals };
  const unit = (await read.prices(config, [full]))(holdingOf(full));
  return { decimals, usd: unit === null ? null : (Number(amount) / 10 ** decimals) * unit };
}

function capLimits(report: ReturnType<typeof capsReport>, request: ReadinessRequest, spent: ReturnType<typeof spendTotals>): CapLimit[] {
  const chainKey = request.chain.key;
  const spentFor = (cap: CapName, chain: boolean) => (cap === "daily" ? (chain ? spent.chain : spent.total) : cap === "bridgeDaily" ? spent.scoped : 0);
  const caps: CapName[] = request.operation === "bridge" ? ["perTx", "daily", "bridgePerTx", "bridgeDaily"] : ["perTx", "daily"];
  const out: CapLimit[] = [];
  for (const cap of caps) {
    const view = report.caps[cap];
    if (view?.source !== "unset" && typeof view?.value === "number") out.push({ cap, chainKey: null, limitUsd: view.value, spentUsd: spentFor(cap, false), layer: view.source });
    const scoped = cap === "perTx" || cap === "daily" ? report.chains[chainKey]?.[cap] : undefined;
    if (scoped && scoped.source !== "unset" && typeof scoped.value === "number") out.push({ cap, chainKey, limitUsd: scoped.value, spentUsd: spentFor(cap, true), layer: scoped.source });
  }
  return out;
}

function spendersOf(config: AppConfig, { chain, operation, router }: ReadinessRequest, native: boolean): readonly string[] {
  if (native || chain.chain.kind !== "evm" || operation === "transfer") return [];
  if (router !== null) return [router];
  if (operation === "swap") return routersForChain(config.routerAllowlist, chain.chain.chainId);
  return config.allowHotApproval ? [] : bridgeSpenders(chain.chain.chainId);
}

async function walletFacts(request: ReadinessRequest, config: AppConfig, read: ReadinessReaders, setup: WhaleSignerSetup, native: boolean): Promise<WalletFacts> {
  const { chain, asset } = request;
  const solana = chain.chain.kind === "solana";
  const address = solana ? setup.solanaAddress : setup.evmAddress;
  const nativeDecimals = solana ? 9 : 18;
  const [balance, nativeBalance] = await Promise.all([read.balance(chain.key, asset.address, address), native ? null : read.balance(chain.key, solana ? WSOL_MINT : NATIVE_ADDRESS, address)]);
  const spenders = spendersOf(config, request, native);
  const allowances = await Promise.all(
    spenders.map(async (spender) => {
      const amount = await read.allowance(chain.key, asset.address, address, spender);
      return amount === null ? [] : [{ spender, amount }];
    }),
  ).then((rows) => rows.flat());
  return {
    address,
    balance,
    native: { symbol: chain.nativeSymbol, decimals: nativeDecimals, balance: native ? balance : nativeBalance, reserve: BigInt(sellBaseUnits(chain.minNativeReserve, nativeDecimals)) },
    allowances: spenders.length > 0 && allowances.length === spenders.length ? allowances : null,
  };
}

function destinationOf(config: AppConfig, { chain, toChain, to }: ReadinessRequest): ReadinessFacts["destination"] {
  if (to === null) return null;
  if (!toChain) return { chainKey: chain.key, address: to, allowed: withdrawListed(config, to) };
  const target = { chainKey: toChain.key, address: to };
  return { ...target, allowed: listed(chainAddresses(new Set([toChain.key]), config.withdrawAllowlist), target) };
}

export async function readiness(env: NodeJS.ProcessEnv, request: ReadinessRequest, readers: Partial<ReadinessReaders> = {}): Promise<Readiness> {
  const envConfig = loadEnvConfig(env);
  const path = capsPath(env);
  const stored = readCaps(path);
  const config = withCaps(envConfig, stored);
  const reason = request.operation === "swap" ? liveSwapBlock(config) : null;
  if (reason) return verdict([{ type: "swap_unavailable", reason }]);
  const read: ReadinessReaders = { ...rpcReaders(config), ...readers };
  const { chain, toChain, asset } = request;
  const native = isNativeAsset({ chainKey: chain.key, address: asset.address });
  const setup = signerSetup(env);
  const { decimals, usd, missingDestinationPrice } = await priced(request, config, read, native);
  const spendFile = setup !== null && setup !== "unreadable" && !(config.live && config.databaseUrl) ? setup.spendFile : undefined;
  const spent = spendTotals(spendFile ? spendRows(spendFile) : new Map(), spendDay(new Date(), config.spendTimezone), BRIDGE_SCOPE, chain.key);
  const blockedChains = [chain, ...(toChain ? [toChain] : [])].flatMap((spec, index) => {
    const cause = chainBlock(config, spec.key, index === 0);
    return cause ? [{ chainKey: spec.key, cause }] : [];
  });
  const quote =
    request.quotedAtMs !== null && request.operation !== "transfer"
      ? (() => {
          const now = config.now?.() ?? Date.now();
          const ageMs = Math.max(0, now - request.quotedAtMs);
          return { quotedAtMs: request.quotedAtMs, ageMs, ttlMs: config.quoteTtlMs, stale: now - request.quotedAtMs >= config.quoteTtlMs };
        })()
      : null;
  const facts: ReadinessFacts = {
    operation: request.operation,
    chainKey: chain.key,
    asset: { address: asset.address, symbol: asset.symbol, decimals, native },
    amount: request.amount,
    broadcast: config.live,
    signer: setup === null ? { kind: "missing" } : setup === "unreadable" ? { kind: "unreadable" } : { kind: "ready", wallet: await walletFacts(request, config, read, setup, native) },
    blockedChains,
    destination: destinationOf(config, request),
    usd,
    missingDestinationPrice,
    caps: capLimits(capsReport(envConfig, stored, path), request, spent),
    quote,
  };
  return verdict(assess(facts));
}

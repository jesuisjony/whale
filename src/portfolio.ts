import { addressFitsChain } from "./balances.js";
import { btcHolding } from "./bitcoin/read.js";
import { BITCOIN_KEY } from "./bitcoin/wallet.js";
import { NATIVE_ADDRESS } from "./broadcast/shared.js";
import { WSOL_MINT } from "./signing-policy.js";
import { addressKey, chainByKey, type QuoteAssets } from "./chains.js";
import type { Asset, BitcoinWalletView } from "./commands.js";
import type { Holding } from "./domain.js";
import type { PriceOf } from "./prices.js";
import { rpcReason } from "./rpc-reason.js";

export type PortfolioRow = { symbol: string; address: string; amount: number; raw?: string; decimals?: number; usd: number | null };

export type PortfolioChain =
  | { chainKey: string; status: "read"; address: string; native: PortfolioRow | null; tokens: PortfolioRow[]; usd: number }
  | { chainKey: string; status: "failed"; reason: string };

export type PortfolioExclusion = { chainKey: string; symbol: string; reason: "no price" } | { chainKey: string; address?: string; reason: "read failed" };

export type PortfolioResult =
  | { kind: "portfolio"; status: "read"; chains: PortfolioChain[]; total: { usd: number; excluded: PortfolioExclusion[] } }
  | { kind: "portfolio"; status: "skipped"; reason: string };

export type ChainHoldings =
  | { chainKey: string; status: "read"; address: string; native: Holding | null; tokens: Holding[]; failedTokens?: string[] }
  | { chainKey: string; status: "failed"; reason: string };

export type PortfolioWallet = { evm: string | null; solana: string | null };

export type PortfolioReaders = {
  balance: (chainKey: string, address: string) => Promise<{ holdings: Holding[]; reason?: string; failedTokens?: string[] }>;
  bitcoin: (() => Promise<BitcoinWalletView | { kind: "bitcoin_wallet"; status: "skipped"; reason: string }>) | null;
  prices: (holdings: readonly Holding[]) => Promise<PriceOf>;
};

const REASON_CHARS = 200;

function failed(chainKey: string, reason: string): ChainHoldings {
  return { chainKey, status: "failed", reason: reason.slice(0, REASON_CHARS) };
}

export async function readChain(chainKey: string, address: string | null, read: PortfolioReaders["balance"]): Promise<ChainHoldings> {
  if (!address) return failed(chainKey, `no wallet address for ${chainKey}`);
  let result: Awaited<ReturnType<typeof read>>;
  try {
    result = await read(chainKey, address);
  } catch (error) {
    return failed(chainKey, rpcReason(error));
  }
  const native = result.holdings.find(item => item.native) ?? null;
  if (!result.holdings.length) return failed(chainKey, result.reason ?? `the ${chainKey} RPC did not return a balance`);
  const tokens = result.holdings.filter(item => !item.native).map((token) => ({ ...token, address: token.tokenAddress ?? token.symbol }));
  if (tokens.some((token) => !addressFitsChain(chainKey, token.address))) return failed(chainKey, `the ${chainKey} RPC returned a token that is not a mint address`);
  return { chainKey, status: "read", address, native, tokens, failedTokens: result.failedTokens };
}

async function readBitcoin(read: NonNullable<PortfolioReaders["bitcoin"]>): Promise<ChainHoldings> {
  let view: Awaited<ReturnType<typeof read>>;
  try {
    view = await read();
  } catch (error) {
    return failed(BITCOIN_KEY, rpcReason(error));
  }
  if (view.status === "skipped") return failed(BITCOIN_KEY, view.reason);
  return { chainKey: BITCOIN_KEY, status: "read", address: view.address, native: btcHolding(view.address, BigInt(view.confirmedSats)), tokens: [] };
}

export async function readPortfolio(chainKeys: readonly string[], wallet: PortfolioWallet, readers: PortfolioReaders): Promise<PortfolioResult> {
  if (!wallet.evm && !wallet.solana && !readers.bitcoin) return { kind: "portfolio", status: "skipped", reason: "set WHALE_SIGNER_KEYSTORE, or TURNKEY_EVM_ADDRESS and TURNKEY_SOLANA_ADDRESS, to read the wallet" };
  const reads = await Promise.all([
    ...chainKeys.flatMap((chainKey) => {
      const kind = chainByKey(chainKey)?.chain.kind;
      if (kind === "evm") return [readChain(chainKey, wallet.evm, readers.balance)];
      if (kind === "solana") return [readChain(chainKey, wallet.solana, readers.balance)];
      return [];
    }),
    ...(readers.bitcoin ? [readBitcoin(readers.bitcoin)] : []),
  ]);
  return pricePortfolio(reads, readers.prices);
}

export async function pricePortfolio(reads: ChainHoldings[], prices: PortfolioReaders["prices"]): Promise<PortfolioResult> {
  const held = reads.flatMap((read) => (read.status === "read" ? read.native ? [read.native, ...read.tokens] : read.tokens : []));
  const priceOf = held.length > 0 ? await prices(held) : () => null;
  return portfolio(reads, priceOf);
}

export function portfolio(reads: readonly ChainHoldings[], priceOf: PriceOf): PortfolioResult {
  const excluded: PortfolioExclusion[] = [];
  const chains = reads.map((read): PortfolioChain => {
    if (read.status === "failed") {
      excluded.push({ chainKey: read.chainKey, reason: "read failed" });
      return read;
    }
    for (const address of read.failedTokens ?? []) excluded.push({ chainKey: read.chainKey, address, reason: "read failed" });
    const row = (holding: Holding): PortfolioRow => {
      const { symbol, address, amount, raw, decimals } = holding;
      const unit = priceOf(holding);
      const usd = unit !== null ? amount * unit : amount === 0 ? 0 : null;
      if (usd === null) excluded.push({ chainKey: read.chainKey, symbol, reason: "no price" });
      return { symbol, address, amount, ...(raw === undefined ? {} : { raw }), ...(decimals === undefined ? {} : { decimals }), usd };
    };
    const native = read.native && row(read.native);
    if (!native) excluded.push({ chainKey: read.chainKey, reason: "read failed" });
    const tokens = read.tokens.map(row);
    const usd = tokens.reduce((sum, item) => sum + (item.usd ?? 0), native?.usd ?? 0);
    return { chainKey: read.chainKey, status: "read", address: read.address, native, tokens, usd };
  });
  const usd = chains.reduce((sum, chain) => sum + (chain.status === "read" ? chain.usd : 0), 0);
  return { kind: "portfolio", status: "read", chains, total: { usd, excluded } };
}

export function fundingAssets(buy: Asset, quotes: QuoteAssets): Asset[] {
  const spec = chainByKey(buy.chainKey);
  if (!spec) return [];
  const solana = spec.chain.kind === "solana";
  const native = { symbol: spec.nativeSymbol, address: solana ? WSOL_MINT : NATIVE_ADDRESS, decimals: solana ? 9 : 18 };
  const seen = new Set([addressKey(spec.key, buy.address)]);
  const assets: Asset[] = [];
  for (const asset of [native, ...(quotes[spec.key] ?? [])]) {
    const key = addressKey(spec.key, asset.address);
    if (seen.has(key)) continue;
    seen.add(key);
    assets.push({ ...asset, chainKey: spec.key, chain: spec.chain });
  }
  return assets;
}

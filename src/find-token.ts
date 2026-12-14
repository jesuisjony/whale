import { z } from "zod";
import { jupiterHeaders, lifiHeaders } from "./aggregators/shared.js";
import { addressFitsChain } from "./balances.js";
import { QUOTE_ASSETS, addressKey, type ChainSpec, type QuoteAsset } from "./chains.js";
import type { AppConfig } from "./config.js";
import type { PairMap } from "./domain.js";
import { resolvePairs } from "./pairs.js";
import { knownChain, parseRequest } from "./schemas.js";
import { BRIDGE_TOKENS } from "./signing-policy/bridge-tokens.js";
import { withTimeout } from "./timeout.js";
import { readVendorText, vendorResponse } from "./vendor-fetch.js";

export type VendorSource = "lifi" | "jupiter";

type TokenFields = { pairMap?: PairMap; chainKey: string; address: string; symbol: string; decimals: number; name: string | null };

export type TokenMatch = TokenFields & ({ source: "whale"; verified: true } | { source: VendorSource; verified: false });

export type FindTokenResult = {
  kind: "find_token";
  chainKey: string;
  symbol: string;
  matches: TokenMatch[];
  ambiguous: boolean;
  unavailable: { source: VendorSource; reason: string }[];
};

const SYMBOL_CHARS = 32;
const NAME_CHARS = 64;
const VENDOR_MATCHES = 20;
const VENDOR_TIMEOUT_MS = 10_000;
const VENDOR_NAMES: Readonly<Record<VendorSource, string>> = { lifi: "LI.FI", jupiter: "Jupiter" };

export const findTokenRequestSchema = z
  .strictObject({ chainKey: knownChain, symbol: z.string().trim().min(1).max(SYMBOL_CHARS), includePools: z.boolean().optional() })
  .transform(({ chainKey, ...rest }) => ({ chain: chainKey, ...rest }));

export type FindTokenRequest = z.output<typeof findTokenRequestSchema>;

export function parseFindToken(raw: unknown): FindTokenRequest {
  return parseRequest(findTokenRequestSchema, raw);
}

const vendorFields = {
  symbol: z.string().max(SYMBOL_CHARS),
  decimals: z.number().int().min(0).max(36),
  name: z.string().nullish().transform((name) => name?.slice(0, NAME_CHARS) ?? null),
};

const lifiToken = z.object({ address: z.string(), ...vendorFields });
const jupiterToken = z.object({ id: z.string(), ...vendorFields }).transform(({ id, ...rest }) => ({ address: id, ...rest }));
const lifiList = z.object({ tokens: z.record(z.string(), z.array(z.unknown())) });
const jupiterList = z.array(z.unknown());

type VendorToken = z.output<typeof lifiToken>;

type Vendor = { source: VendorSource; url: URL; headers: Record<string, string>; entries: (body: unknown) => unknown[] | null; token: z.ZodType<VendorToken> };

function vendorFor(config: AppConfig, spec: ChainSpec, symbol: string): Vendor | null {
  const { chain } = spec;
  if (chain.kind === "evm") {
    const url = new URL(`${config.lifiBase}/tokens`);
    url.searchParams.set("chains", String(chain.chainId));
    const entries = (body: unknown) => {
      const parsed = lifiList.safeParse(body);
      return parsed.success ? (parsed.data.tokens[String(chain.chainId)] ?? []) : null;
    };
    return { source: "lifi", url, headers: lifiHeaders(config), entries, token: lifiToken };
  }
  if (chain.kind === "solana") {
    const url = new URL("/tokens/v2/search", config.jupiterBase);
    url.searchParams.set("query", symbol);
    return { source: "jupiter", url, headers: jupiterHeaders(config), entries: (body) => jupiterList.safeParse(body).data ?? null, token: jupiterToken };
  }
  return null;
}

class Unavailable extends Error {}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function vendorTokens(spec: ChainSpec, vendor: Vendor, fetchImpl: typeof fetch): Promise<VendorToken[]> {
  const text = await withTimeout(VENDOR_TIMEOUT_MS, async (signal) => {
    const response = await vendorResponse(fetchImpl, vendor.url.toString(), { method: "GET", headers: vendor.headers, signal });
    if (!response.ok) throw new Unavailable(`answered HTTP ${response.status}`);
    return readVendorText(response);
  });
  const entries = vendor.entries(json(text));
  if (!entries) throw new Unavailable("did not send a token list");
  return entries.flatMap((entry) => {
    const token = vendor.token.safeParse(entry);
    return token.success && addressFitsChain(spec.key, token.data.address) ? [token.data] : [];
  });
}

function unavailableReason(error: unknown): string {
  if (error instanceof Unavailable) return error.message;
  if (error instanceof Error && error.message === "vendor body too large") return "sent a token list over 4 MB";
  return "could not be reached";
}

function builtIn(spec: ChainSpec): QuoteAsset[] {
  const chainId = spec.chain.kind === "evm" ? spec.chain.chainId : null;
  const bridged = Object.entries(BRIDGE_TOKENS).flatMap(([symbol, byChain]) => {
    const token = chainId === null ? undefined : byChain[chainId];
    return token ? [{ symbol, ...token }] : [];
  });
  return [...(QUOTE_ASSETS[spec.key] ?? []), ...bridged];
}

function firstPerAddress(chainKey: string, symbol: string, candidates: readonly TokenMatch[]): TokenMatch[] {
  const wanted = symbol.toLowerCase();
  const seen = new Set<string>();
  const out: TokenMatch[] = [];
  let vendors = 0;
  for (const candidate of candidates) {
    const key = addressKey(chainKey, candidate.address);
    if (candidate.symbol.toLowerCase() !== wanted || seen.has(key) || (!candidate.verified && vendors === VENDOR_MATCHES)) continue;
    seen.add(key);
    if (!candidate.verified) vendors += 1;
    out.push(candidate);
  }
  return out;
}

export async function findToken(config: AppConfig, request: FindTokenRequest, fetchImpl: typeof fetch = fetch): Promise<FindTokenResult> {
  const { chain, symbol } = request;
  const canonical = builtIn(chain).map((asset): TokenMatch => ({ chainKey: chain.key, ...asset, name: null, source: "whale", verified: true }));
  const vendor = vendorFor(config, chain, symbol);
  const unavailable: FindTokenResult["unavailable"] = [];
  let listed: TokenMatch[] = [];
  if (vendor) {
    try {
      listed = (await vendorTokens(chain, vendor, fetchImpl)).map((token): TokenMatch => ({ chainKey: chain.key, ...token, source: vendor.source, verified: false }));
    } catch (error) {
      unavailable.push({ source: vendor.source, reason: `${VENDOR_NAMES[vendor.source]} ${unavailableReason(error)}` });
    }
  }
  const matches = firstPerAddress(chain.key, symbol, [...canonical, ...listed]);
  if (request.includePools) {
    await Promise.all(matches.map(async (match) => {
      match.pairMap = await resolvePairs(config, chain.key, match.address, fetchImpl);
    }));
  }
  return { kind: "find_token", chainKey: chain.key, symbol, matches, ambiguous: matches.length > 1, unavailable };
}

export const FIND_TOKEN_TOOL = {
  name: "find_token",
  description:
    "Find the token for a symbol on one chain before you use its address. symbol matches case-insensitively. Set includePools to true to read each contract’s Dexscreener pairMap. pools lists quote assets in descending liquidity order. top is the deepest pool or null if no pools are available. It returns every match with its chainKey, address, symbol, decimals, name, source, and verified. verified is true only for Whale's built-in tokens (source whale), which come first. Matches from LI.FI's token list on an EVM chain or Jupiter's token search on Solana have verified false. A lookalike with the same symbol and another address is listed as one of them and never replaces a built-in token. ambiguous is true when there is more than one match: Whale never picks one, so ask the user which address to use. A symbol with no match returns an empty matches list, not an error. A token list that cannot be read is named in unavailable with the reason, and the built-in matches still return. It only reads: it signs nothing, sends nothing, and moves no money.",
  inputSchema: z.toJSONSchema(findTokenRequestSchema, { io: "input" }),
} as const;

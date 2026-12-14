import { createHmac } from "node:crypto";
import { withTimeout } from "../timeout.js";
import type { AppConfig } from "../config.js";
import type { QuoteHop } from "../quote-hop.js";
import { validSellAmount } from "../quote-hop.js";
import type { HopQuote } from "../executor.js";
import { impactPctFromUsd } from "../quotes.js";
import { PROVIDER_REGISTRY, callProvider, chainKeyOf, empty, jupiterHeaders, jupiterQuote, jupiterQuoteUrl, lifiHeaders, lifiQuote, lifiUrl, nowMs, oneInchSchema, okxSchema, providersFor, quoteKyber, signableProvider, veloraSchema, withNet, zeroExHeaders, zeroExQuote, zeroExUrl, type QuoteProviderId, type Reference } from "./shared.js";

async function quoteOne(config: AppConfig, id: QuoteProviderId, hop: QuoteHop, reference: Reference | null, fetchImpl: typeof fetch, signal: AbortSignal): Promise<HopQuote> {
  const key = chainKeyOf(hop.chain);
  if (id === "jupiter") {
    const body = await callProvider(config, id, jupiterQuoteUrl(config, hop, config.raceSlippageBps), { headers: jupiterHeaders(config) }, fetchImpl, signal);
    if (!body) return empty();
    return withNet(jupiterQuote(config, body), reference, key);
  }
  if (hop.chain.kind !== "evm") {
    if (id !== "okx") return empty();
    return quoteOkx(config, "501", hop, reference, fetchImpl, signal, key);
  }
  const chainId = hop.chain.chainId;
  if (id === "zeroex") return quoteZeroExRace(config, hop, chainId, reference, fetchImpl, signal, key);
  if (id === "lifi") return quoteLifiSame(config, hop, chainId, reference, fetchImpl, signal, key);
  if (id === "oneinch") return quoteOneInch(config, hop, chainId, reference, fetchImpl, signal, key);
  if (id === "kyberswap") return quoteKyber(config, hop, chainId, reference, fetchImpl, signal, key);
  if (id === "velora") return quoteVelora(config, hop, chainId, reference, fetchImpl, signal, key);
  return quoteOkx(config, String(chainId), hop, reference, fetchImpl, signal, key);
}

async function quoteZeroExRace(config: AppConfig, hop: QuoteHop, chainId: number, reference: Reference | null, fetchImpl: typeof fetch, signal: AbortSignal, key: string): Promise<HopQuote> {
  const taker = hop.taker ?? null;
  const body = await callProvider(config, "zeroex", zeroExUrl(config, hop, chainId, taker, config.raceSlippageBps), { headers: zeroExHeaders(config) }, fetchImpl, signal);
  if (!body) return empty();
  return withNet({ ...zeroExQuote(body, reference), taker }, reference, key);
}

async function quoteLifiSame(config: AppConfig, hop: QuoteHop, chainId: number, reference: Reference | null, fetchImpl: typeof fetch, signal: AbortSignal, key: string): Promise<HopQuote> {
  const taker = hop.taker ?? null;
  if (!taker) return empty();
  const body = await callProvider(config, "lifi", lifiUrl(config, hop, chainId, taker, config.raceSlippageBps), { headers: lifiHeaders(config) }, fetchImpl, signal);
  if (!body) return empty();
  return withNet({ ...lifiQuote(config, body, reference, chainId), taker }, reference, key);
}

async function quoteOneInch(config: AppConfig, hop: QuoteHop, chainId: number, reference: Reference | null, fetchImpl: typeof fetch, signal: AbortSignal, key: string): Promise<HopQuote> {
  const url = new URL(`${config.oneInchBase}/swap/v6.1/${chainId}/quote`);
  url.searchParams.set("src", hop.sellAddress);
  url.searchParams.set("dst", hop.buyAddress);
  url.searchParams.set("amount", hop.sellAmount);
  const body = await callProvider(config, "oneinch", url.toString(), { headers: { Authorization: `Bearer ${config.keys.oneInch}` } }, fetchImpl, signal);
  const parsed = oneInchSchema.safeParse(body);
  if (!parsed.success) return empty();
  const impact = reference ? impactPctFromUsd(reference.spentUsd, Number(parsed.data.dstAmount) / 10 ** reference.decimals, reference.priceUsd) : null;
  return withNet({ priceImpactPct: impact, feeUsd: 0, buyAmount: parsed.data.dstAmount, provider: "oneinch", signable: false, raw: body }, reference, key);
}

async function quoteVelora(config: AppConfig, hop: QuoteHop, chainId: number, reference: Reference | null, fetchImpl: typeof fetch, signal: AbortSignal, key: string): Promise<HopQuote> {
  if (hop.sellDecimals === undefined || !reference) return empty();
  const url = new URL(`${config.veloraBase}/prices`);
  url.searchParams.set("version", "6.2");
  url.searchParams.set("srcDecimals", String(hop.sellDecimals));
  url.searchParams.set("destDecimals", String(reference.decimals));
  url.searchParams.set("srcToken", hop.sellAddress);
  url.searchParams.set("destToken", hop.buyAddress);
  url.searchParams.set("amount", hop.sellAmount);
  url.searchParams.set("side", "SELL");
  url.searchParams.set("network", String(chainId));
  if (config.keys.veloraPartner) url.searchParams.set("partner", config.keys.veloraPartner);
  const body = await callProvider(config, "velora", url.toString(), {}, fetchImpl, signal);
  const parsed = veloraSchema.safeParse(body);
  if (!parsed.success) return empty();
  const gas = parsed.data.priceRoute.gasCostUSD ? Number(parsed.data.priceRoute.gasCostUSD) : null;
  const impact = reference ? impactPctFromUsd(reference.spentUsd, Number(parsed.data.priceRoute.destAmount) / 10 ** reference.decimals, reference.priceUsd) : null;
  return withNet(
    { priceImpactPct: impact, feeUsd: 0, buyAmount: parsed.data.priceRoute.destAmount, provider: "velora", signable: false, raw: body },
    reference,
    key,
    Number.isFinite(gas ?? NaN) ? gas : null,
  );
}

async function quoteOkx(config: AppConfig, chainIndex: string, hop: QuoteHop, reference: Reference | null, fetchImpl: typeof fetch, signal: AbortSignal, key: string): Promise<HopQuote> {
  const path = `/api/v6/dex/aggregator/quote?${new URLSearchParams({
    chainIndex,
    amount: hop.sellAmount,
    fromTokenAddress: hop.sellAddress,
    toTokenAddress: hop.buyAddress,
    swapMode: "exactIn",
  }).toString()}`;
  const timestamp = new Date().toISOString();
  const sign = createHmac("sha256", config.keys.okxSecret ?? "")
    .update(`${timestamp}GET${path}`)
    .digest("base64");
  const body = await callProvider(
    config,
    "okx",
    `https://web3.okx.com${path}`,
    {
      headers: {
        "OK-ACCESS-KEY": config.keys.okxKey ?? "",
        "OK-ACCESS-SIGN": sign,
        "OK-ACCESS-TIMESTAMP": timestamp,
        "OK-ACCESS-PASSPHRASE": config.keys.okxPassphrase ?? "",
      },
    },
    fetchImpl,
    signal,
  );
  const parsed = okxSchema.safeParse(body);
  if (!parsed.success || parsed.data.code !== "0" || !parsed.data.data[0]) return empty();
  const row = parsed.data.data[0];
  const fee = row.tradeFee ? Number(row.tradeFee) : 0;
  const impact = reference ? impactPctFromUsd(reference.spentUsd, Number(row.toTokenAmount) / 10 ** reference.decimals, reference.priceUsd) : null;
  return withNet(
    { priceImpactPct: impact, feeUsd: Number.isFinite(fee) ? fee : 0, buyAmount: row.toTokenAmount, provider: "okx", signable: false, raw: body },
    reference,
    key,
    null,
  );
}

export function chooseQuote(quotes: readonly HopQuote[]): HopQuote {
  const usable = quotes.filter((quote) => Number.isFinite(quote.priceImpactPct) && validSellAmount(quote.buyAmount));
  if (usable.length === 0) return empty();
  const signable = usable.filter((quote) => quote.signable !== false);
  const pool = signable.length > 0 ? signable : usable;
  pool.sort((a, b) => {
    if (a.netOutputUsd !== b.netOutputUsd) return (b.netOutputUsd ?? -Infinity) - (a.netOutputUsd ?? -Infinity);
    return (a.priceImpactPct ?? 0) - (b.priceImpactPct ?? 0) || (a.feeUsd + (a.gasUsd ?? 0)) - (b.feeUsd + (b.gasUsd ?? 0));
  });
  const winner = pool[0];
  if (!winner) return empty();
  const unsigned = usable
    .filter((quote) => quote.signable === false && quote.netOutputUsd !== undefined && (winner.netOutputUsd === undefined || quote.netOutputUsd > winner.netOutputUsd))
    .sort((a, b) => (b.netOutputUsd ?? 0) - (a.netOutputUsd ?? 0))[0];
  if (!unsigned?.provider) return winner;
  return { ...winner, note: `unsigned ${unsigned.provider} net ${unsigned.netOutputUsd}` };
}

export function chooseLargestOutput(quotes: readonly HopQuote[]): HopQuote {
  const usable = quotes.filter((quote) => /^[1-9]\d{0,77}$/.test(quote.buyAmount));
  return usable.reduce<HopQuote | null>((best, quote) => (best === null || BigInt(quote.buyAmount) > BigInt(best.buyAmount) ? quote : best), null) ?? empty();
}

export function chooseSignableQuote(quotes: readonly HopQuote[]): HopQuote {
  const signable = quotes.filter((quote) => quote.signable !== false);
  const checked = chooseQuote(signable);
  return checked.priceImpactPct === null ? chooseLargestOutput(signable) : checked;
}

export async function raceProviderQuotes(config: AppConfig, hop: QuoteHop, reference: Reference | null, fetchImpl: typeof fetch = fetch, choose: (quotes: readonly HopQuote[]) => HopQuote = chooseQuote): Promise<HopQuote> {
  if (!validSellAmount(hop.sellAmount)) return empty();
  const ids = providersFor(hop.chain, config);
  const unsupported = Object.keys(PROVIDER_REGISTRY);
  const canExecute = (id: QuoteProviderId) => id === "lifi" ? Boolean(hop.taker) : signableProvider(config, id);
  const report = (quote: HopQuote): HopQuote => {
    const notes = [quote.note];
    if (quote.provider && quote.priceImpactPct === null) notes.push("no price reference, so the price impact is unknown");
    notes.push(`unsupported: ${unsupported.join(", ")}`);
    return { ...quote, note: notes.filter(Boolean).join(". ") };
  };
  if (ids.length === 0) return report(empty());
  const limit = hop.slippageBps;
  const raceConfig = limit === undefined ? config : { ...config, raceSlippageBps: Math.min(config.raceSlippageBps, Math.floor(limit)) };
  const capPct = limit === undefined ? Infinity : limit / 100;
  const eligible = (quote: HopQuote) => validSellAmount(quote.buyAmount) && (quote.priceImpactPct === null ? reference === null : quote.priceImpactPct <= capPct);
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(new Error("quote deadline")), config.quoteDeadlineMs);
  const slots: Array<HopQuote | undefined> = ids.map(() => undefined);
  await new Promise<void>((resolve) => {
    let pending = ids.length;
    let signablePending = ids.filter(canExecute).length;
    let usableSignable = false;
    let done = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      done = true;
      clearTimeout(grace);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, config.quoteDeadlineMs);
    const calls = ids.map((id, index) =>
      withTimeout(config.quoteTimeoutMs, (signal) => quoteOne(raceConfig, id, hop, reference, fetchImpl, signal), deadline.signal)
        .catch(() => empty())
        .then((quote) => {
          if (done) return;
          slots[index] = { ...quote, quotedAtMs: nowMs(config) };
          pending -= 1;
          if (canExecute(id)) signablePending -= 1;
          if (quote.signable !== false && eligible(quote)) usableSignable = true;
          if (pending === 0) finish();
          else if (usableSignable && signablePending === 0) grace ??= setTimeout(finish, config.raceGraceMs);
        }),
    );
    void Promise.allSettled(calls).then(() => clearTimeout(deadlineTimer));
  });
  const now = nowMs(config);
  const fresh = slots.filter((quote): quote is HopQuote => quote?.quotedAtMs !== undefined && now - quote.quotedAtMs < config.quoteTtlMs);
  for (const quote of fresh) {
    if (quote.provider && quote.signable === false) unsupported.push(quote.provider);
  }
  const winner = choose(fresh.filter(eligible));
  if (winner.buyAmount === "0" && fresh.some((quote) => quote.signable !== false && quote.priceImpactPct !== null && quote.priceImpactPct > capPct)) {
    return report({ ...winner, rejection: "no route inside the slippage cap" });
  }
  return report(winner);
}

import assert from "node:assert/strict";
import test from "node:test";
import { chooseLargestOutput, chooseQuote, chooseSignableQuote, raceProviderQuotes } from "../src/aggregators/race.js";
import { firmKyber, firmZeroEx } from "../src/aggregators/firm.js";
import { resetProviderGuards } from "../src/aggregators/shared.js";
import { loadConfig } from "../src/config.js";
import type { HopQuote } from "../src/executor.js";
import { CAPS } from "./fixtures.js";

const USDC = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN = "0xdddddddddddddddddddddddddddddddddddddddd";
const ROUTER = "0x1111111111111111111111111111111111111111";
const OWNER = "0x2222222222222222222222222222222222222222";
const solanaHop = { sellAddress: "So11111111111111111111111111111111111111112", buyAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", sellAmount: "1000000", chain: { kind: "solana" as const } };
const arbitrumHop = { sellAddress: USDC, buyAddress: TOKEN, sellAmount: "5000000", chain: { kind: "evm" as const, chainId: 42161 } };

const quote = (provider: string, net: number, extra: Partial<HopQuote> = {}): HopQuote => ({ provider, priceImpactPct: 0.1, feeUsd: 0, buyAmount: "1000", netOutputUsd: net, ...extra });

function counting(answer: (url: URL, init: RequestInit | undefined) => Promise<Response> | Response): { fetchImpl: typeof fetch; urls: URL[] } {
  const urls: URL[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    urls.push(url);
    return answer(url, init);
  }) as typeof fetch;
  return { fetchImpl, urls };
}

test("chooseQuote takes the best signable quote and names a better unsigned one in a note", () => {
  const picked = chooseQuote([quote("oneinch", 12, { signable: false }), quote("zeroex", 10), quote("kyberswap", 11)]);
  assert.equal(picked.provider, "kyberswap");
  assert.equal(picked.note, "unsigned oneinch net 12");
  assert.equal(chooseQuote([quote("oneinch", 12, { signable: false }), quote("velora", 13, { signable: false })]).provider, "velora", "with no signable quote the best unsigned one wins");
});

test("chooseQuote drops quotes with no price impact or a malformed amount, and returns the empty quote when none is left", () => {
  const unusable = [quote("zeroex", 50, { priceImpactPct: null }), quote("kyberswap", 40, { buyAmount: "1.5" })];
  assert.deepEqual(chooseQuote(unusable), { priceImpactPct: null, feeUsd: 0, buyAmount: "0", signable: false });
  assert.equal(chooseQuote([...unusable, quote("lifi", 1)]).provider, "lifi");
});

test("without a USD net, chooseQuote ranks by lower price impact, then lower fee", () => {
  const plain = (provider: string, priceImpactPct: number, feeUsd: number): HopQuote => ({ provider, priceImpactPct, feeUsd, buyAmount: "1000" });
  assert.equal(chooseQuote([plain("a", 0.5, 0), plain("b", 0.2, 3), plain("c", 0.2, 1)]).provider, "c");
});

test("chooseSignableQuote ignores unsigned quotes and falls back to the largest output when no signable quote has an impact", () => {
  const noImpact = (provider: string, buyAmount: string, signable = true): HopQuote => ({ provider, priceImpactPct: null, feeUsd: 0, buyAmount, signable });
  assert.equal(chooseSignableQuote([noImpact("zeroex", "900"), noImpact("kyberswap", "1200"), noImpact("oneinch", "5000", false)]).provider, "kyberswap");
  assert.equal(chooseSignableQuote([quote("oneinch", 99, { signable: false })]).buyAmount, "0");
  assert.equal(chooseLargestOutput([noImpact("a", "0"), noImpact("b", "007")]).buyAmount, "0", "zero and padded amounts are not outputs");
});

test("the race refuses a malformed sell amount before any provider call", async () => {
  resetProviderGuards();
  const { fetchImpl, urls } = counting(() => new Response("{}"));
  for (const sellAmount of ["0", "01", "1.5", "-1", ""]) {
    assert.equal((await raceProviderQuotes(loadConfig({ ...CAPS }), { ...solanaHop, sellAmount }, null, fetchImpl)).buyAmount, "0");
  }
  assert.equal(urls.length, 0);
});

test("the race answers by QUOTE_DEADLINE_MS with the empty quote when every provider hangs", async () => {
  resetProviderGuards();
  const config = loadConfig({ ...CAPS, QUOTE_TIMEOUT_MS: "5000", QUOTE_DEADLINE_MS: "80" });
  const { fetchImpl, urls } = counting((_url, init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
  const started = Date.now();
  const result = await raceProviderQuotes(config, solanaHop, null, fetchImpl);
  assert.equal(result.priceImpactPct, null);
  assert.ok(Date.now() - started < 1_000, `race took ${Date.now() - started}ms`);
  assert.deepEqual(urls.map((url) => url.pathname.split("/").pop()), ["quote"], "Solana without OKX keys asks Jupiter alone");
});

test("the race returns Jupiter's quote on Solana, stamped with the time it arrived", async () => {
  resetProviderGuards();
  const config = { ...loadConfig({ ...CAPS }), now: () => 4_242 };
  const { fetchImpl } = counting(() => new Response(JSON.stringify({ outAmount: "990000", priceImpactPct: "0.001" })));
  const result = await raceProviderQuotes(config, solanaHop, null, fetchImpl);
  assert.deepEqual([result.provider, result.buyAmount, result.signable, result.quotedAtMs], ["jupiter", "990000", true, 4_242]);
});

test("firmZeroEx without a key and firmKyber on a chain Kyber does not serve make no call", async () => {
  resetProviderGuards();
  const { fetchImpl, urls } = counting(() => new Response("{}"));
  assert.equal((await firmZeroEx(loadConfig({ ...CAPS }), arbitrumHop, 42161, OWNER, null, fetchImpl)).buyAmount, "0");
  assert.equal((await firmKyber(loadConfig({ ...CAPS }), { ...arbitrumHop, chain: { kind: "evm", chainId: 999_999 } }, 999_999, OWNER, null, fetchImpl)).buyAmount, "0");
  assert.equal(urls.length, 0);
});

test("firmKyber prepares the router call the build step returns, and gives the empty quote when the build fails", async () => {
  resetProviderGuards();
  const routes = { data: { routeSummary: { amountOut: "10000000", routerAddress: ROUTER } } };
  const builds: unknown[] = [];
  const kyber = (build: () => Response) =>
    counting((url, init) => {
      if (!url.pathname.endsWith("/route/build")) return new Response(JSON.stringify(routes));
      builds.push(JSON.parse(String(init?.body)));
      return build();
    });
  const config = loadConfig({ ...CAPS });
  const good = kyber(() => new Response(JSON.stringify({ data: { data: "0x07", routerAddress: ROUTER, transactionValue: "5", amountOut: "10000000" } })));
  const firm = await firmKyber(config, arbitrumHop, 42161, OWNER, { spentUsd: 5, priceUsd: 0.5, decimals: 6 }, good.fetchImpl, 75);
  assert.deepEqual(firm.prepared, { to: ROUTER, data: "0x07", value: "5" });
  assert.equal(firm.buyAmount, "10000000");
  assert.deepEqual(builds[0], { routeSummary: routes.data.routeSummary, sender: OWNER, recipient: OWNER, slippageTolerance: 75, source: config.keys.kyberClientId });
  const bad = kyber(() => new Response(JSON.stringify({ data: {} })));
  assert.equal((await firmKyber(config, arbitrumHop, 42161, OWNER, null, bad.fetchImpl)).prepared, undefined);
});

const reference = { spentUsd: 100, priceUsd: 1, decimals: 2 };

function kyberResponse(amountOut: string): Response {
  return Response.json({ data: { routeSummary: { amountOut, routerAddress: ROUTER, gasUsd: "0" } } });
}

test("the caller's slippage excludes a higher net before selection and reaches the provider", async () => {
  resetProviderGuards();
  const config = loadConfig({ ZEROX_API_KEY: "fixture" });
  const { fetchImpl, urls } = counting((url) => url.pathname.endsWith("/routes") ? kyberResponse("9998") : Response.json({ buyAmount: "9999" }));
  const winner = await raceProviderQuotes(config, { ...arbitrumHop, taker: OWNER, slippageBps: 1 }, reference, fetchImpl);
  assert.equal(winner.provider, "zeroex");
  assert.equal(urls.find((url) => url.hostname === "api.0x.org")?.searchParams.get("slippageBps"), "1");
  assert.match(winner.note ?? "", /unsupported.*odos.*jumper/i);
  const none = await raceProviderQuotes(config, { ...arbitrumHop, slippageBps: 0 }, reference, fetchImpl, chooseSignableQuote);
  assert.equal(none.buyAmount, "0");
});

test("the race waits past grace for a better executable quote within the deadline", async () => {
  resetProviderGuards();
  const config = loadConfig({ ZEROX_API_KEY: "fixture", RACE_GRACE_MS: "1" });
  const { fetchImpl } = counting(async (url) => {
    if (!url.pathname.endsWith("/routes")) return Response.json({ buyAmount: "9999" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return kyberResponse("10000");
  });
  assert.equal((await raceProviderQuotes(config, arbitrumHop, reference, fetchImpl)).provider, "kyberswap");
});

test("a better quote that expires while the race waits cannot win", async () => {
  resetProviderGuards();
  let now = 0;
  const config = { ...loadConfig({ ZEROX_API_KEY: "fixture" }), now: () => now };
  const { fetchImpl } = counting(async (url) => {
    if (!url.pathname.endsWith("/routes")) return Response.json({ buyAmount: "11000" });
    await new Promise((resolve) => setImmediate(resolve));
    now += config.quoteTtlMs;
    return kyberResponse("10000");
  });
  assert.equal((await raceProviderQuotes(config, arbitrumHop, reference, fetchImpl)).provider, "kyberswap");
});

test("a rate limit without Retry-After leaves other providers available during cooldown", async () => {
  resetProviderGuards();
  const config = loadConfig({ ZEROX_API_KEY: "fixture" });
  const { fetchImpl, urls } = counting((url) => url.pathname.endsWith("/routes") ? kyberResponse("10000") : new Response("", { status: 429 }));
  for (let i = 0; i < 2; i++) assert.equal((await raceProviderQuotes(config, arbitrumHop, reference, fetchImpl)).provider, "kyberswap");
  assert.equal(urls.filter((url) => url.hostname === "api.0x.org").length, 1);
});

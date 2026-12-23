import assert from "node:assert/strict";
import test from "node:test";
import { parseCommand } from "../src/cli.js";
import { commandDeps, readAddressBalance } from "../src/command-callers.js";
import { run, type Asset } from "../src/commands.js";
import type { ExecutionReport, RouteQuote, SwapIntent } from "../src/domain.js";
import { intentSchema } from "../src/schemas.js";

const sell: Asset = { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: "0x1111111111111111111111111111111111111111", symbol: "USDC", decimals: 6 };
const buy: Asset = { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: "0x2222222222222222222222222222222222222222", symbol: "WETH", decimals: 18 };

const quote = (planId: string, feeUsd: number): RouteQuote => ({
  planId,
  kind: "aggregator",
  hops: ["USDC->WETH"],
  priceImpactPct: 0.1,
  feeUsd,
  buyAmount: "1",
});

test("a quote with no provider skips and does not call out", async () => {
  const result = await run({ kind: "quote", sell, buy, sellAmount: "1000000", taker: null, slippageBps: 50 });
  assert.equal(result.kind, "quote");
  if (result.kind !== "quote") return;
  assert.equal(result.status, "skipped");
  assert.equal(result.quote, null);
});

const swapArgs = ["swap", "--sell-chain", "base", "--sell-address", sell.address, "--sell-symbol", "USDC", "--sell-decimals", "6", "--buy-chain", "base", "--buy-address", buy.address, "--buy-symbol", "WETH", "--buy-decimals", "18", "--sell-amount", "1000000", "--slippage-bps", "50", "--idempotency-key", "s1"];

test("a dry-run swap with no quote deps skips and does not call execute", async () => {
  let called = 0;
  const result = await run(
    { kind: "swap", idempotencyKey: "s1", sell, buy, sellAmount: "1000000", slippageBps: 50, mode: "dry_run" },
    {
      execute: async () => {
        called += 1;
        throw new Error("execute");
      },
    },
  );
  assert.equal(called, 0);
  assert.deepEqual(result, { kind: "swap", status: "skipped", quote: null, reason: "no swap limits configured" });
});

test("a live swap calls execute once with a positive notional and the stub does not send", async () => {
  let called = 0;
  const result = await run(
    { kind: "swap", idempotencyKey: "s-live", sell, buy, sellAmount: "1000000", slippageBps: 50, mode: "live", notionalUsd: 1 },
    {
      execute: async (intent: SwapIntent) => {
        called += 1;
        assert.equal(intent.notionalUsd > 0, true);
        assert.equal(intentSchema.safeParse(intent).success, true);
        const report: ExecutionReport = {
          idempotencyKey: intent.idempotencyKey,
          mode: "live",
          decision: "skipped",
          reason: "stub",
          venue: "base",
          route: null,
          latency: { alertReceivedMs: 1 },
        };
        return report;
      },
    },
  );
  assert.equal(called, 1);
  assert.equal(result.kind, "swap");
  assert.equal(result.kind === "swap" && "report" in result ? result.report.reason : null, "stub");
});

test("an intent cannot authorize one chain key and sign on another chain", () => {
  const valid = {
    idempotencyKey: "chain-binding",
    side: "buy" as const,
    notionalUsd: 1,
    slippageBps: 50,
    token: { ...sell, pairMap: { pools: [], top: null } },
    holdings: [],
    hyperliquid: null,
    receivedAtMs: 0,
  };
  assert.equal(intentSchema.safeParse(valid).success, true);
  assert.equal(intentSchema.safeParse({ ...valid, token: { ...valid.token, chain: { kind: "evm", chainId: 1 } } }).success, false);
  assert.equal(intentSchema.safeParse({ ...valid, token: { ...valid.token, chainKey: "solana" } }).success, false);
  assert.equal(intentSchema.safeParse({ ...valid, alternates: [{ ...valid.token, chain: { kind: "evm", chainId: 1 } }] }).success, false);
});

test("a dry-run transfer would send and a live transfer is skipped", async () => {
  const dry = await run({ kind: "transfer", idempotencyKey: "t1", asset: sell, to: "0xabc", amount: "1", mode: "dry_run" });
  assert.equal(dry.kind, "transfer");
  if (dry.kind === "transfer") assert.equal(dry.status, "would_send");
  const live = await run({ kind: "transfer", idempotencyKey: "t2", asset: sell, to: "0xabc", amount: "1", mode: "live" });
  assert.equal(live.kind, "transfer");
  if (live.kind === "transfer") assert.equal(live.status, "skipped");
});

test("the cli parses a quote", () => {
  const command = parseCommand(["quote", "--sell-chain", "base", "--sell-address", sell.address, "--sell-symbol", "USDC", "--sell-decimals", "6", "--buy-chain", "base", "--buy-address", buy.address, "--buy-symbol", "WETH", "--buy-decimals", "18", "--sell-amount", "1000000", "--slippage-bps", "50"]);
  assert.equal(command.kind, "quote");
});

test("swap stays dry-run unless --live carries a positive notional", () => {
  const dry = parseCommand(swapArgs);
  assert.equal(dry.kind, "swap");
  if (dry.kind === "swap") assert.equal(dry.mode, "dry_run");
  const live = parseCommand([...swapArgs, "--live", "--notional-usd", "1"]);
  assert.equal(live.kind, "swap");
  if (live.kind === "swap" && live.mode === "live") assert.equal(live.notionalUsd, 1);
  assert.throws(() => parseCommand([...swapArgs, "--live"]), /--notional-usd must be a positive number/);
  assert.throws(() => parseCommand([...swapArgs, "--live", "--notional-usd", "0"]), /--notional-usd must be a positive number/);
  const transfer = parseCommand(["transfer", "--idempotency-key", "t1", "--to", "0xabc", "--amount", "1", "--asset-chain", "base", "--asset-address", sell.address, "--asset-symbol", "USDC", "--asset-decimals", "6", "--live"]);
  assert.equal(transfer.kind, "transfer");
  if (transfer.kind === "transfer") assert.equal(transfer.mode, "live");
});

test("balance filtering does not merge distinct Solana addresses that differ only by case", async () => {
  const canonical = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const impersonator = canonical.replace("EPj", "Epj");
  const result = await run(
    { kind: "balance", chainKey: "solana", address: canonical },
    {
      readBalance: async () => ({
        holdings: [
          { symbol: "USDC", address: canonical, amount: 1, usd: 1, native: false, chainKey: "solana" },
          { symbol: "FAKE", address: impersonator, amount: 2, usd: 2, native: false, chainKey: "solana" },
        ],
      }),
    },
  );
  assert.equal(result.kind, "balance");
  if (result.kind === "balance") assert.deepEqual(result.holdings.map((holding) => holding.address), [canonical]);
});

test("a keyless quote uses Kyber and a missing rpc url names that variable", async (t) => {
  const quoteCommand = parseCommand(["quote", "--sell-chain", "base", "--sell-address", sell.address, "--sell-symbol", "USDC", "--sell-decimals", "6", "--buy-chain", "base", "--buy-address", buy.address, "--buy-symbol", "WETH", "--buy-decimals", "18", "--sell-amount", "1000000", "--slippage-bps", "50"]);
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    if (new URL(String(input)).hostname !== "aggregator-api.kyberswap.com") return new Response("{}", { status: 404 });
    return Response.json({ data: { routeSummary: { amountOut: "5000", routerAddress: `0x${"a".repeat(40)}` } } });
  });
  const quoted = await run(quoteCommand, commandDeps({}, quoteCommand));
  assert.ok(quoted.kind === "quote" && quoted.status === "quoted");
  assert.equal(quoted.quote.provider, "kyberswap");
  const read = await readAddressBalance({}, "base", sell.address);
  assert.deepEqual(read.holdings, []);
  assert.match(read.reason ?? "", /RPC_URL_8453/);
  const result = await run({ kind: "balance", chainKey: "base", address: sell.address }, { readBalance: async () => read });
  assert.equal(result.kind, "balance");
  if (result.kind === "balance") {
    assert.deepEqual(result.holdings, []);
    assert.match(result.reason ?? "", /RPC_URL_8453/);
  }
});

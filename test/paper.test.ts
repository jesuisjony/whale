import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseCommand } from "../src/cli.js";
import { PAPER_SWAP_REASON, run, type Asset, type CommandDeps, type WalletCommand } from "../src/commands.js";
import type { RouteQuote } from "../src/domain.js";
import { callTool } from "../src/mcp-server.js";

const USDC: Asset = { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 };
const WETH: Asset = { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 };

const QUOTE: RouteQuote = { planId: "plan-1", kind: "aggregator", hops: ["USDC->WETH"], priceImpactPct: 0.1, feeUsd: 0, buyAmount: "2000000000000000", provider: "0x", signable: true, chainKey: "base" };

function paperCommand(key: string): Extract<WalletCommand, { kind: "swap"; mode: "paper" }> {
  return { kind: "swap", idempotencyKey: key, sell: USDC, buy: WETH, sellAmount: "5000000", slippageBps: 50, mode: "paper" };
}

function deps(quote: RouteQuote = QUOTE): CommandDeps & { quotes: string[] } {
  const quotes: string[] = [];
  return {
    quotes,
    swapLimits: { enabledChainKeys: new Set(["base"]), maxSlippageBps: 300, executionReserveBps: 0 },
    quote: async (command) => {
      quotes.push(command.sellAmount);
      return quote;
    },
  };
}

const FILL = {
  kind: "swap",
  status: "paper_fill",
  fill: {
    chainKey: "base",
    sell: { address: USDC.address, symbol: "USDC", amount: "5000000" },
    buy: { address: WETH.address, symbol: "WETH", amount: "1990000000000000", quotedAmount: "2000000000000000" },
    route: ["USDC->WETH"],
    quoteSource: "0x",
    slippageBps: 50,
  },
  reason: PAPER_SWAP_REASON,
};

test("a paper swap returns the quoted output less slippage as a simulated fill", async () => {
  assert.deepEqual(await run(paperCommand("p1"), deps()), FILL);
});

test("a paper swap is a pure function of the quote and writes nothing to disk", async () => {
  const home = mkdtempSync(join(tmpdir(), "whale-paper-"));
  const saved = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
  process.env.HOME = home;
  process.env.XDG_DATA_HOME = join(home, "data");
  try {
    const first = await run(paperCommand("p2"), { ...deps(), now: () => 1 });
    const again = await run(paperCommand("p2"), { ...deps(), now: () => 9_999 });
    const otherKey = await run(paperCommand("p3"), deps());
    assert.deepEqual(first, FILL);
    assert.deepEqual(again, FILL);
    assert.deepEqual(otherKey, FILL);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.deepEqual(readdirSync(home), []);
});

test("a paper swap skips where the dry run skips and on a quote with no whole-number output", async () => {
  const disabled = deps();
  assert.deepEqual(await run(paperCommand("p4"), { ...disabled, swapLimits: { ...disabled.swapLimits!, enabledChainKeys: new Set() } }), { kind: "swap", status: "skipped", quote: null, reason: "chain base is disabled" });
  assert.deepEqual(disabled.quotes, []);
  assert.deepEqual(await run(paperCommand("p5"), deps({ ...QUOTE, buyAmount: "1.5" })), { kind: "swap", status: "skipped", quote: null, reason: "the quote has no whole-number output" });
});

test("a paper swap through MCP with WHALE_BROADCAST on and a signer makes no signer or network call", async () => {
  const signed: unknown[] = [];
  const fetched: string[] = [];
  const saved = process.env.WHALE_BROADCAST;
  const original = globalThis.fetch;
  process.env.WHALE_BROADCAST = "true";
  globalThis.fetch = async (input) => {
    fetched.push(String(input));
    throw new Error("a paper swap reached the network");
  };
  try {
    const result = await callTool(
      {
        executorUrl: "http://127.0.0.1:1",
        executorAuthToken: null,
        localSend: async (command) => {
          signed.push(command);
          throw new Error("a paper swap reached the signer");
        },
        runCommand: (command: WalletCommand) => run(command, deps()),
      },
      "swap",
      { ...paperCommand("p6"), kind: undefined },
    );
    assert.deepEqual(result, FILL);
  } finally {
    globalThis.fetch = original;
    if (saved === undefined) delete process.env.WHALE_BROADCAST;
    else process.env.WHALE_BROADCAST = saved;
  }
  assert.deepEqual(signed, []);
  assert.deepEqual(fetched, []);
});

test("swap --paper parses like a dry run and needs no notional", () => {
  const args = ["swap", "--sell-chain", "base", "--sell-address", USDC.address, "--sell-symbol", "USDC", "--buy-chain", "base", "--buy-address", WETH.address, "--buy-symbol", "WETH", "--sell-amount", "5000000", "--slippage-bps", "50", "--idempotency-key", "c1"];
  const paper = parseCommand([...args, "--paper"]);
  assert.ok(paper.kind === "swap" && paper.mode === "paper");
  assert.equal("notionalUsd" in paper, false);
  assert.deepEqual(parseCommand([...args, "--paper", "--notional-usd", "5"]), { ...paper, notionalUsd: 5 });
  assert.throws(() => parseCommand([...args, "--paper", "--live", "--notional-usd", "5"]), /not both/);
});

for (const [scenario, buyAmount] of [["zero quoted output", "0"], ["output rounded to zero after slippage", "1"]] as const) {
  test(`a paper swap skips ${scenario}`, async () => {
    const result = await run(paperCommand("empty"), deps({ ...QUOTE, buyAmount }));
    assert.deepEqual(result, { kind: "swap", status: "skipped", quote: null, reason: "no positive output after slippage" });
  });
}

test("a paper swap labels unknown price impact and skips the route", async () => {
  const result = await run(paperCommand("unpriced"), deps({ ...QUOTE, priceImpactPct: null }));
  assert.deepEqual(result, { kind: "swap", status: "skipped", quote: null, priceImpact: "unknown", reason: "price impact is unknown" });
});

test("a paper swap skips a failed quote provider without exposing its error", async () => {
  const result = await run(paperCommand("failed"), { ...deps(), quote: async () => { throw new Error("provider details"); } });
  assert.deepEqual(result, { kind: "swap", status: "skipped", quote: null, reason: "quote provider failed" });
});

test("a paper swap skips when the provider returns no quote", async () => {
  const result = await run(paperCommand("missing"), { ...deps(), quote: async () => null });
  assert.deepEqual(result, { kind: "swap", status: "skipped", quote: null, reason: "no quote" });
});

test("paper keeps the exact input inside slippage and rejects inconsistent sizing before quoting", async () => {
  const command = { ...paperCommand("sizing"), mode: "paper" as const, notionalUsd: 5 };
  const provider = deps();
  const simulate = (price: number | null, decimals = 6) => run(command, { ...provider, paperSell: async () => ({ decimals, price }) });
  assert.deepEqual(await simulate(0.996), FILL);
  for (const result of [await simulate(0.99), await simulate(1.01), await simulate(null), await simulate(1, 9), await run({ ...paperCommand("invalid"), sellAmount: "5.0" }, provider)]) {
    assert.ok(result.kind === "swap" && "status" in result && result.status === "skipped");
  }
  assert.deepEqual(provider.quotes, [command.sellAmount]);
});

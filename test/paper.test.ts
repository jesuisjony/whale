import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseCommand } from "../src/cli.js";
import { run, type Asset, type WalletCommand } from "../src/commands.js";
import type { RouteQuote } from "../src/domain.js";
import { callTool } from "../src/mcp-server.js";
import { depositPaper, paperSwap, readLedger, runPaper, type PaperDeps, type PaperSwap } from "../src/paper.js";

const USDC: Asset = { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", decimals: 6 };
const WETH: Asset = { chain: { kind: "evm", chainId: 8453 }, chainKey: "base", address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18 };

function paperCommand(key: string, sellAmount = "5000000"): PaperSwap {
  return { kind: "swap", idempotencyKey: key, sell: USDC, buy: WETH, sellAmount, slippageBps: 50, mode: "paper", notionalUsd: 5 };
}

function setup(deposit = "10000000") {
  const ledger = join(mkdtempSync(join(tmpdir(), "whale-paper-")), "data", "paper-ledger.jsonl");
  depositPaper(ledger, USDC, deposit, 0);
  const quotes: string[] = [];
  const deps: PaperDeps = {
    ledger,
    caps: { maxUsdPerTrade: null, dailyUsdCap: null, spendTimezone: "UTC" },
    swapLimits: { enabledChainKeys: new Set(["base"]), maxSlippageBps: 300, executionReserveBps: 0 },
    quote: async (command): Promise<RouteQuote> => {
      quotes.push(command.sellAmount);
      return { planId: "0x", kind: "aggregator", hops: ["USDC->WETH"], priceImpactPct: 0.1, feeUsd: 0, buyAmount: "2000000000000000", provider: "0x", signable: true, chainKey: "base" };
    },
    screen: async () => "allow",
    prices: async () => () => 1,
    now: () => 1_000,
  };
  return { ledger, deps, quotes };
}

const fills = (ledger: string) => readLedger(ledger).filter((row) => row.kind === "fill");

test("a paper swap records a fill from the aggregator's quote less slippage and lowers the paper balance", async () => {
  const { ledger, deps } = setup();
  const result = await paperSwap(paperCommand("p1"), deps);
  assert.ok("report" in result);
  assert.equal(result.report.mode, "paper");
  assert.equal(result.report.decision, "sent");
  assert.deepEqual(result.report.held, { token: WETH.address, amount: "1990000000000000" });
  assert.equal(result.report.txs, undefined);
  const [fill] = fills(ledger);
  assert.ok(fill?.kind === "fill");
  assert.equal(fill.quoteSource, "0x");
  assert.deepEqual(fill.route, ["USDC->WETH"]);
  assert.equal(fill.buy.quotedAmount, "2000000000000000");
  assert.equal(fill.atMs, 1_000);
  const shown = runPaper({ WHALE_PAPER_LEDGER: ledger }, ["show"]);
  assert.deepEqual(
    shown.holdings.map((item) => [item.symbol, item.amount]),
    [
      ["USDC", "5000000"],
      ["WETH", "1990000000000000"],
    ],
  );
  assert.equal(statSync(ledger).mode & 0o777, 0o600);
});

test("the same idempotency key returns the same fill and leaves one ledger row", async () => {
  const { ledger, deps, quotes } = setup();
  const first = await paperSwap(paperCommand("p2"), deps);
  const again = await paperSwap(paperCommand("p2"), { ...deps, now: () => 9_999 });
  assert.deepEqual(again, first);
  assert.equal(fills(ledger).length, 1);
  assert.equal(quotes.length, 1);
  await assert.rejects(paperSwap(paperCommand("p2", "4000000"), deps), /used for a different command/);
});

test("a paper swap over the paper balance is refused and records nothing", async () => {
  const { ledger, deps, quotes } = setup("1000000");
  const result = await paperSwap(paperCommand("p3"), deps);
  assert.ok("report" in result);
  assert.equal(result.report.decision, "skipped");
  assert.match(result.report.reason, /over the paper balance of 1000000/);
  assert.equal(fills(ledger).length, 0);
  assert.deepEqual(quotes, []);
});

test("a paper swap refuses what the live path refuses besides the signer", async () => {
  const { ledger, deps } = setup();
  const reason = async (overrides: Partial<PaperDeps>) => {
    const result = await paperSwap(paperCommand(`r${Math.random()}`), { ...deps, ...overrides });
    return "report" in result ? result.report.reason : null;
  };
  assert.equal(await reason({ swapLimits: { ...deps.swapLimits, enabledChainKeys: new Set() } }), "chain base is disabled");
  assert.equal(await reason({ screen: async () => "deny" }), "token screening rejected the contract");
  assert.equal(await reason({ prices: async () => (holding) => (holding.symbol === "WETH" ? null : 1) }), "no USD price for WETH");
  assert.equal(await reason({ caps: { ...deps.caps, maxUsdPerTrade: 4 } }), "notional exceeds 4 USD");
  assert.equal(fills(ledger).length, 0);
});

test("a paper swap through MCP with WHALE_BROADCAST on and a signer makes no signer or network call", async () => {
  const { ledger, deps } = setup();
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
        runCommand: (command: WalletCommand) => run(command, { paperSwap: (paper) => paperSwap(paper, deps) }),
      },
      "swap",
      { ...paperCommand("p4"), kind: undefined },
    );
    assert.equal((result as { report: { mode: string; decision: string } }).report.decision, "sent");
  } finally {
    globalThis.fetch = original;
    if (saved === undefined) delete process.env.WHALE_BROADCAST;
    else process.env.WHALE_BROADCAST = saved;
  }
  assert.deepEqual(signed, []);
  assert.deepEqual(fetched, []);
  assert.equal(fills(ledger).length, 1);
});

test("swap --paper parses like --live and a deposit is written to a fresh 0600 ledger", () => {
  const args = ["swap", "--sell-chain", "base", "--sell-address", USDC.address, "--sell-symbol", "USDC", "--buy-chain", "base", "--buy-address", WETH.address, "--buy-symbol", "WETH", "--sell-amount", "5000000", "--slippage-bps", "50", "--idempotency-key", "c1"];
  const paper = parseCommand([...args, "--paper", "--notional-usd", "5"]);
  assert.ok(paper.kind === "swap" && paper.mode === "paper");
  assert.equal(paper.notionalUsd, 5);
  assert.throws(() => parseCommand([...args, "--paper"]), /--notional-usd must be a positive number/);
  assert.throws(() => parseCommand([...args, "--paper", "--live", "--notional-usd", "5"]), /not both/);
  const ledger = join(mkdtempSync(join(tmpdir(), "whale-paper-")), "ledger.jsonl");
  runPaper({ WHALE_PAPER_LEDGER: ledger }, ["deposit", "--chain", "base", "--address", USDC.address, "--symbol", "USDC", "--amount", "7"]);
  assert.equal(statSync(ledger).mode & 0o777, 0o600);
  assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 1);
  assert.throws(() => runPaper({ WHALE_PAPER_LEDGER: ledger }, ["deposit", "--chain", "base", "--address", USDC.address, "--symbol", "USDC", "--amount", "-1"]), /positive whole number/);
});

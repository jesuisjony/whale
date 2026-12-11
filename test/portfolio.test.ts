import assert from "node:assert/strict";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { parseCommand } from "../src/cli.js";
import type { Holding } from "../src/domain.js";
import { createHandler } from "../src/mcp-server.js";
import { readPortfolio, type PortfolioReaders } from "../src/portfolio.js";

const EVM = "0x1111111111111111111111111111111111111111";
const SOLANA = Keypair.generate().publicKey.toBase58();
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function native(chainKey: string, symbol: string, amount: number, address: string): Holding {
  return { symbol, address, amount, usd: 0, native: true, decimals: symbol === "SOL" ? 9 : 18, chainKey };
}

function splToken(mint: string, amount: number): Holding {
  return { symbol: mint, address: SOLANA, amount, raw: String(amount * 1_000_000), usd: 0, native: false, decimals: 6, chainKey: "solana" };
}

const PRICES: Record<string, number> = { "native:ETH": 3000, "native:SOL": 150, [USDC]: 1 };

function readers(balances: Record<string, () => Promise<{ holdings: Holding[]; reason?: string }>>): PortfolioReaders {
  return {
    balance: (chainKey) => balances[chainKey](),
    bitcoin: null,
    prices: async () => (holding) => PRICES[holding.native ? `native:${holding.symbol}` : holding.address] ?? null,
  };
}

const wallet = { evm: EVM, solana: SOLANA };

const healthy = {
  base: async () => ({ holdings: [native("base", "ETH", 0.5, EVM)] }),
  arbitrum: async () => ({ holdings: [native("arbitrum", "ETH", 0.25, EVM)] }),
  solana: async () => ({ holdings: [native("solana", "SOL", 2, SOLANA), splToken(USDC, 40)] }),
};

test("portfolio reads two EVM chains and Solana and adds them into one total", async () => {
  const result = await readPortfolio(["base", "arbitrum", "solana"], wallet, readers(healthy));
  assert.equal(result.status, "read");
  if (result.status !== "read") return;
  assert.deepEqual(
    result.chains.map((chain) => (chain.status === "read" ? [chain.chainKey, chain.address, chain.usd] : [chain.chainKey, chain.reason])),
    [["base", EVM, 1500], ["arbitrum", EVM, 750], ["solana", SOLANA, 340]],
  );
  const solana = result.chains[2];
  assert.ok(solana.status === "read");
  assert.deepEqual(solana.tokens, [{ symbol: USDC, address: USDC, amount: 40, raw: "40000000", decimals: 6, usd: 40 }]);
  assert.deepEqual(result.total, { usd: 2590, excluded: [] });
});

test("a chain whose RPC fails is listed as failed and the other chains still return", async () => {
  const secret = `https://rpc.example/${"k".repeat(5000)}`;
  const result = await readPortfolio(["base", "arbitrum", "solana"], wallet, readers({
    ...healthy,
    arbitrum: async () => {
      throw new Error(`fetch to ${secret} failed`);
    },
  }));
  assert.equal(result.status, "read");
  if (result.status !== "read") return;
  const arbitrum = result.chains[1];
  assert.equal(arbitrum.status, "failed");
  if (arbitrum.status === "failed") {
    assert.equal(arbitrum.reason, "rpc request failed");
    assert.ok(!arbitrum.reason.includes("rpc.example"));
  }
  assert.deepEqual(result.chains.map((chain) => [chain.chainKey, chain.status]), [["base", "read"], ["arbitrum", "failed"], ["solana", "read"]]);
  assert.deepEqual(result.total, { usd: 1840, excluded: [{ chainKey: "arbitrum", reason: "read failed" }] });
});

test("text a balance read returns is bounded before it reaches the agent", async () => {
  const result = await readPortfolio(["base", "solana"], wallet, readers({
    base: async () => ({ holdings: [], reason: "x".repeat(10_000) }),
    solana: async () => ({ holdings: [native("solana", "SOL", 1, SOLANA), splToken("m".repeat(10_000), 1)] }),
  }));
  assert.equal(result.status, "read");
  if (result.status !== "read") return;
  assert.deepEqual(result.chains, [
    { chainKey: "base", status: "failed", reason: "x".repeat(200) },
    { chainKey: "solana", status: "failed", reason: "the solana RPC returned a token that is not a mint address" },
  ]);
});

test("an unpriced token has usd null and is left out of the total, which says so", async () => {
  const result = await readPortfolio(["solana"], wallet, readers({
    solana: async () => ({ holdings: [native("solana", "SOL", 1, SOLANA), splToken(USDC, 10), splToken(BONK, 1_000_000)] }),
  }));
  assert.equal(result.status, "read");
  if (result.status !== "read") return;
  const solana = result.chains[0];
  assert.ok(solana.status === "read");
  assert.deepEqual(solana.tokens.map((token) => [token.symbol, token.usd]), [[USDC, 10], [BONK, null]]);
  assert.equal(solana.usd, 160);
  assert.deepEqual(result.total, { usd: 160, excluded: [{ chainKey: "solana", symbol: BONK, reason: "no price" }] });
});

test("an empty native balance with no price counts as zero and is not excluded", async () => {
  const result = await readPortfolio(["base"], wallet, { ...readers({ base: async () => ({ holdings: [native("base", "ETH", 0, EVM)] }) }), prices: async () => () => null });
  assert.equal(result.status, "read");
  if (result.status === "read") assert.deepEqual(result.total, { usd: 0, excluded: [] });
});

test("portfolio with no wallet address skips without reading", async () => {
  let reads = 0;
  const result = await readPortfolio(["base"], { evm: null, solana: null }, { ...readers({}), balance: async () => (reads++, { holdings: [] }) });
  assert.equal(result.status, "skipped");
  assert.equal(reads, 0);
});

test("the portfolio tool and CLI command read and never reach the signer", async () => {
  assert.deepEqual(parseCommand(["portfolio"]), { kind: "portfolio" });
  const seen: string[] = [];
  const handle = createHandler({
    executorUrl: "http://executor",
    executorAuthToken: null,
    fetchImpl: async () => assert.fail("portfolio calls no executor"),
    localSend: async () => assert.fail("portfolio sends nothing to whale-signer"),
    runCommand: async (command) => {
      seen.push(command.kind);
      return { kind: "portfolio", status: "skipped", reason: "stub" };
    },
  });
  const reply = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "portfolio", arguments: {} } })) as { result: { isError?: boolean; content: { text: string }[] } };
  assert.equal(reply.result.isError, undefined);
  assert.deepEqual(JSON.parse(reply.result.content[0].text), { kind: "portfolio", status: "skipped", reason: "stub" });
  assert.deepEqual(seen, ["portfolio"]);
});

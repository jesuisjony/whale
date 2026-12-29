import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readAddressBalance } from "../src/command-callers.js";
import { run } from "../src/commands.js";
import { readPortfolio } from "../src/portfolio.js";

const owner = "0x1111111111111111111111111111111111111111";

function mockRpc(t: TestContext, chainId: number, failWeth = false) {
  const urls = new Set<string>();
  t.mock.method(globalThis, "fetch", async (input: unknown, init: RequestInit) => {
    urls.add(String(input));
    const { id, method, params } = JSON.parse(String(init.body));
    const reply = (result: string) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "eth_chainId") return reply(`0x${chainId.toString(16)}`);
    if (method === "eth_getBalance" && params[0] === owner) return reply("0xde0b6b3a7640000");
    if (method === "eth_call" && params[0].data === `0x70a08231${owner.slice(2).padStart(64, "0")}`) {
      const contract = params[0].to.toLowerCase();
      if (contract === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913") return reply(`0x${"16e360".padStart(64, "0")}`);
      if (!failWeth) return reply(`0x${"0".repeat(64)}`);
    }
    return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: "unavailable" } });
  });
  return urls;
}

for (const [key, id, url] of [
  ["robinhood", 4663, "https://rpc.mainnet.chain.robinhood.com/"],
  ["hyperevm", 999, "https://rpc.hyperliquid.xyz/evm"],
] as const) {
  test(`${key} balances use the default RPC unless overridden or disabled`, async (t) => {
    const urls = mockRpc(t, id);
    const fallback = await readAddressBalance({}, key, owner);
    assert.equal(fallback.holdings[0]?.amount, 1);
    assert.deepEqual([...urls], [url]);
    urls.clear();
    const env = { [`RPC_URL_${id}`]: "https://override.test/rpc" };
    const override = await readAddressBalance(env, key, owner);
    assert.equal(override.holdings[0]?.amount, 1);
    assert.deepEqual([...urls], [env[`RPC_URL_${id}`]]);
    urls.clear();
    const disabled = await readAddressBalance({ ...env, DISABLED_CHAINS: `base, ${key}` }, key, owner);
    assert.ok(disabled.reason);
    assert.equal(urls.size, 0);
  });
}

test("Base balances include native and configured tokens with their own decimals", async (t) => {
  mockRpc(t, 8453);
  const { holdings, reason } = await readAddressBalance({ RPC_URL_8453: "https://base.test/rpc" }, "base", owner);
  assert.equal(reason, undefined);
  const result = await run({ kind: "balance", chainKey: "base", address: owner }, { readBalance: async () => ({ holdings }) });
  assert.deepEqual(result, { kind: "balance", holdings });
  assert.deepEqual(holdings.map(({ symbol, decimals, native, amount }) => ({ symbol, decimals, native, amount })), [
    { symbol: "ETH", decimals: 18, native: true, amount: 1 },
    { symbol: "USDC", decimals: 6, native: false, amount: 1.5 },
    { symbol: "WETH", decimals: 18, native: false, amount: 0 },
  ]);
});

test("a failed token call preserves readable Base balances", async (t) => {
  mockRpc(t, 8453, true);
  const { holdings, reason } = await readAddressBalance({ RPC_URL_8453: "https://base.test/rpc" }, "base", owner);
  assert.equal(reason, undefined);
  assert.deepEqual(holdings.map(({ symbol }) => symbol), ["ETH", "USDC"]);
});

test("portfolio pricing receives the contract for each EVM token", async (t) => {
  mockRpc(t, 8453);
  const result = await readPortfolio(["base"], { evm: owner, solana: null }, {
    balance: (key, address) => readAddressBalance({ RPC_URL_8453: "https://base.test/rpc" }, key, address),
    bitcoin: null,
    prices: async () => holding => holding.address.toLowerCase() === "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" ? 1 : null,
  });
  assert.ok(result.status === "read");
  const base = result.chains[0];
  assert.ok(base.status === "read");
  assert.equal(base.tokens[0].usd, 1.5);
});

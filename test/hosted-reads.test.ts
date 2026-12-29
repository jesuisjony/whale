import { Connection, type PublicKey } from "@solana/web3.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hostedRead } from "../src/executor-server/hosted-reads.js";

const address = "0x1111111111111111111111111111111111111111";
const other = "0x2222222222222222222222222222222222222222";
const env = { TURNKEY_EVM_ADDRESS: other, HYPERLIQUID_ACCOUNT_ADDRESS: other, RPC_URL_8453: "https://base.test/rpc" };

test("hosted verification reads the receipt and pending transaction for the scoped address", async (t) => {
  const tx = "0x" + "ab".repeat(32);
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === "eth_chainId") return Response.json({ jsonrpc: "2.0", id, result: "0x2105" });
    methods.push(method);
    assert.deepEqual(params, [tx]);
    return Response.json({ jsonrpc: "2.0", id, result: null });
  });
  const result = await hostedRead({ kind: "verify_tx", input: { chainKey: "base", address, tx } }, env);
  assert.ok(result.kind === "verify_tx" && result.status === "not_found");
  assert.equal(result.wallet, address);
  assert.deepEqual(methods, ["eth_getTransactionReceipt", "eth_getTransactionByHash"]);
});

test("hosted Hyperliquid reads never fall back to the executor account", async (t) => {
  const files: Record<string, string> = { clearinghouseState: "clearinghouse-state", frontendOpenOrders: "frontend-open-orders", metaAndAssetCtxs: "meta-and-asset-ctxs" };
  const users: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { user, type } = JSON.parse(String(init.body));
    if (user) users.push(user);
    return new Response(readFileSync(new URL(`../../test/fixtures/hyperliquid/${files[type]}.json`, import.meta.url), "utf8"));
  });
  const missing = await hostedRead({ kind: "perp_positions", address: null }, env);
  assert.ok("status" in missing && missing.status === "skipped");
  assert.match(missing.reason, /Hyperliquid/);
  const result = await hostedRead({ kind: "perp_positions", address }, env);
  assert.ok(result.kind === "perp_positions" && result.account);
  assert.equal(result.account.account, address);
  assert.deepEqual(users, [address, address]);
});

test("hosted portfolio values registered and policy tokens and lists partial failures", async (t) => {
  const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
  const extra = "0x3333333333333333333333333333333333333333";
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    if (String(url).includes("/simple/price")) return Response.json({ ethereum: { usd: 100 } });
    if (String(url).includes("/simple/token_price")) return Response.json({ [usdc]: { usd: 1 }, [extra]: { usd: 2 } });
    const { id, method, params } = JSON.parse(String(init.body));
    const reply = (result: string) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "eth_chainId") return reply("0x2105");
    if (method === "eth_getBalance" && params[0] === address) return reply("0xde0b6b3a7640000");
    if (params[0].data === "0x313ce567") return reply("0x" + "6".padStart(64, "0"));
    if (params[0].data.endsWith(address.slice(2)) && [usdc, extra].includes(params[0].to.toLowerCase())) return reply("0x" + "f4240".padStart(64, "0"));
    return reply("0x");
  });
  const result = await hostedRead({ kind: "portfolio", accounts: [{ chainKey: "base", address, tokens: [extra, usdc] }, { chainKey: "solana", address: "11111111111111111111111111111111" }] }, { ...env, DISABLED_CHAINS: "solana" });
  assert.ok(result.kind === "portfolio" && result.status === "read");
  assert.equal(result.total.usd, 103);
  assert.deepEqual(result.total.excluded.map((item) => item.chainKey), ["base", "solana"]);
  assert.ok(result.chains[0].status === "read");
  assert.deepEqual(result.chains[0].tokens.map((token) => token.usd), [1, 2]);
});

test("hosted portfolio reads both SPL programs and excludes tokens without prices", async (t) => {
  const owner = "11111111111111111111111111111111";
  const mint = "So11111111111111111111111111111111111111113";
  const programs = new Set<string>();
  t.mock.method(Connection.prototype, "getBalance", async () => 0);
  t.mock.method(Connection.prototype, "getParsedTokenAccountsByOwner", async (key: PublicKey, filter: { programId: PublicKey }) => {
    assert.equal(key.toBase58(), owner);
    programs.add(filter.programId.toBase58());
    const info = { mint, tokenAmount: { amount: "1000000", decimals: 6 } };
    return { value: [{ account: { data: { parsed: { info } } } }] };
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const result = await hostedRead({ kind: "portfolio", accounts: [{ chainKey: "solana", address: owner }] }, { SOLANA_RPC_URL: "https://sol.test" });
  assert.ok(result.kind === "portfolio" && result.status === "read");
  assert.equal(programs.size, 2);
  assert.ok(result.chains[0].status === "read");
  assert.partialDeepStrictEqual(result.chains[0].tokens, [{ address: mint, amount: 2, usd: null }]);
  assert.deepEqual(result.total.excluded, [{ chainKey: "solana", symbol: mint, reason: "no price" }]);
});

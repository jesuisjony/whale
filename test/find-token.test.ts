import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { findTokenArgs } from "../src/cli.js";
import { loadEnvConfig } from "../src/config.js";
import { findToken, parseFindToken, type FindTokenResult } from "../src/find-token.js";
import { createHandler } from "../src/mcp-server.js";

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const LOOKALIKE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02914";
const SOLANA_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const LIFI_KEY = "lifi-key-0123456789abcdef";
const JUPITER_KEY = "jupiter-key-0123456789abcdef";

const canonical = { chainKey: "base", address: BASE_USDC, symbol: "USDC", decimals: 6, name: null, source: "whale", verified: true };

type Call = { url: URL; method: string; body: unknown; headers: Record<string, string> };

function vendor(answer: (url: URL) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ?? null, headers: { ...(init?.headers as Record<string, string>) } });
    return answer(url);
  };
  return { calls, fetchImpl };
}

const lifi = (tokens: unknown[]) => () => Response.json({ tokens: { 8453: tokens } });

const find = (raw: unknown, fetchImpl: typeof fetch, env: NodeJS.ProcessEnv = {}) => findToken(loadEnvConfig(env), parseFindToken(raw), fetchImpl);

test("USDC on base returns Whale's canonical address with verified true, whatever the case of the symbol", async () => {
  const { calls, fetchImpl } = vendor(lifi([{ address: BASE_USDC.toLowerCase(), symbol: "USDC", decimals: 6, name: "USD Coin" }, { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", decimals: 18, name: "Wrapped Ether" }]));
  for (const symbol of ["USDC", "usdc"]) {
    const result = await find({ chainKey: "base", symbol }, fetchImpl, { LIFI_API_KEY: LIFI_KEY });
    assert.deepEqual(result, { kind: "find_token", chainKey: "base", symbol, matches: [canonical], ambiguous: false, unavailable: [] });
  }
  assert.equal(calls[0]?.url.toString(), "https://li.quest/v1/tokens?chains=8453");
  assert.equal(calls[0]?.headers["x-lifi-api-key"], LIFI_KEY);
});

test("two aggregator entries for one symbol both return, neither is verified, and the result is ambiguous", async () => {
  const first = "0x6982508145454ce325ddbe47a25d4ec3d2311933";
  const second = "0x1111111111111111111111111111111111111111";
  const { fetchImpl } = vendor(lifi([{ address: first, symbol: "PEPE", decimals: 18, name: "Pepe" }, { address: second, symbol: "pepe", decimals: 9, name: "Pepe Base" }]));
  const result = await find({ chainKey: "base", symbol: "PEPE" }, fetchImpl);
  assert.deepEqual(result.matches, [
    { chainKey: "base", address: first, symbol: "PEPE", decimals: 18, name: "Pepe", source: "lifi", verified: false },
    { chainKey: "base", address: second, symbol: "pepe", decimals: 9, name: "Pepe Base", source: "lifi", verified: false },
  ]);
  assert.equal(result.ambiguous, true);
});

test("an unknown symbol returns an empty list, not an error", async () => {
  const { fetchImpl } = vendor(lifi([{ address: BASE_USDC, symbol: "USDC", decimals: 6, name: "USD Coin" }]));
  assert.deepEqual(await find({ chainKey: "base", symbol: "NOPE" }, fetchImpl), { kind: "find_token", chainKey: "base", symbol: "NOPE", matches: [], ambiguous: false, unavailable: [] });
  assert.deepEqual((await find({ chainKey: "hypercore", symbol: "USDC" }, vendor(() => Response.json([])).fetchImpl)).matches, []);
});

test("a lookalike with the same symbol never replaces or reorders the canonical token", async () => {
  const { fetchImpl } = vendor(lifi([
    { address: LOOKALIKE, symbol: "USDC", decimals: 6, name: "USD Coin" },
    { address: BASE_USDC.toLowerCase(), symbol: "USDC", decimals: 18, name: "USD Coin (bridged)" },
  ]));
  const result = await find({ chainKey: "base", symbol: "USDC" }, fetchImpl);
  assert.deepEqual(result.matches, [canonical, { chainKey: "base", address: LOOKALIKE, symbol: "USDC", decimals: 6, name: "USD Coin", source: "lifi", verified: false }]);
  assert.equal(result.ambiguous, true);
});

test("on Solana Jupiter's search adds unverified matches after the canonical mint", async () => {
  const lookalike = Keypair.generate().publicKey.toBase58();
  const { calls, fetchImpl } = vendor(() => Response.json([
    { id: lookalike, symbol: "USDC", name: "USD Coin", decimals: 6 },
    { id: SOLANA_USDC, symbol: "USDC", name: "USD Coin", decimals: 6 },
    { id: "So11111111111111111111111111111111111111112", symbol: "USDC.e", name: "not it", decimals: 6 },
  ]));
  const result = await find({ chainKey: "solana", symbol: "USDC" }, fetchImpl, { JUPITER_API_KEY: JUPITER_KEY });
  assert.deepEqual(result.matches, [
    { chainKey: "solana", address: SOLANA_USDC, symbol: "USDC", decimals: 6, name: null, source: "whale", verified: true },
    { chainKey: "solana", address: lookalike, symbol: "USDC", decimals: 6, name: "USD Coin", source: "jupiter", verified: false },
  ]);
  assert.equal(calls[0]?.url.toString(), "https://api.jup.ag/tokens/v2/search?query=USDC");
  assert.equal(calls[0]?.headers["x-api-key"], JUPITER_KEY);
});

test("vendor entries are bounded: a bad address or decimals is dropped, a name is cut to 64 characters, and at most 20 return", async () => {
  const address = (index: number) => `0x${index.toString(16).padStart(40, "0")}`;
  const many = Array.from({ length: 30 }, (_, index) => ({ address: address(index + 1), symbol: "DOG", decimals: 18, name: "d".repeat(500) }));
  const bad = [
    { address: "0xnot-an-address", symbol: "DOG", decimals: 18, name: "bad address" },
    { address: address(999), symbol: "DOG", decimals: 77, name: "bad decimals" },
    { address: address(998), symbol: "DOG", decimals: 1.5, name: "fractional decimals" },
    { address: address(997), symbol: "DOG", name: "no decimals" },
  ];
  const { fetchImpl } = vendor(lifi([...bad, ...many]));
  const result = await find({ chainKey: "base", symbol: "DOG" }, fetchImpl);
  assert.equal(result.matches.length, 20);
  assert.deepEqual(result.matches.map((match) => match.address), many.slice(0, 20).map((entry) => entry.address));
  assert.ok(result.matches.every((match) => match.name?.length === 64 && match.verified === false));
});

test("a vendor that fails still returns the canonical token and names itself unavailable without leaking the key", async () => {
  const failures: [string, () => Response | Promise<Response>][] = [
    ["http error", () => new Response(`denied ${LIFI_KEY}`, { status: 500 })],
    ["not json", () => new Response(`<html>${LIFI_KEY}</html>`, { status: 200 })],
    ["wrong shape", () => Response.json({ tokens: [LIFI_KEY] })],
    ["too large", () => new Response("[]", { status: 200, headers: { "content-length": String(5 * 1024 * 1024) } })],
    ["network", () => Promise.reject(new Error(`connect ECONNREFUSED https://li.quest/v1/tokens?key=${LIFI_KEY}`))],
  ];
  for (const [label, answer] of failures) {
    const result = await find({ chainKey: "base", symbol: "USDC" }, vendor(answer).fetchImpl, { LIFI_API_KEY: LIFI_KEY });
    assert.deepEqual(result.matches, [canonical], label);
    assert.equal(result.unavailable.length, 1, label);
    const [unavailable] = result.unavailable;
    assert.equal(unavailable?.source, "lifi", label);
    assert.ok(unavailable && unavailable.reason.length > 0 && unavailable.reason.length <= 200, label);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(LIFI_KEY), label);
  }
});

test("find_token only reads: every vendor call is a GET with no body", async () => {
  const { calls, fetchImpl } = vendor((url) => (url.hostname === "li.quest" ? Response.json({ tokens: { 8453: [] } }) : Response.json([])));
  await find({ chainKey: "base", symbol: "USDC" }, fetchImpl);
  await find({ chainKey: "solana", symbol: "SOL" }, fetchImpl);
  await find({ chainKey: "hypercore", symbol: "USDC" }, fetchImpl);
  assert.deepEqual(calls.map((call) => [call.url.hostname, call.method, call.body]), [["li.quest", "GET", null], ["api.jup.ag", "GET", null]]);
});

test("the find_token MCP tool returns the lookup, and a bad request is an error that names the field", async () => {
  const { fetchImpl } = vendor(lifi([{ address: LOOKALIKE, symbol: "USDC", decimals: 6, name: "USD Coin" }]));
  const handle = createHandler({ executorUrl: "http://executor", executorAuthToken: null, fetchImpl, env: {} });
  const call = async (args: Record<string, unknown>) => {
    const reply = (await handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "find_token", arguments: args } })) as { result: { isError?: boolean; content: { text: string }[] } };
    return reply.result;
  };
  const ok = await call({ chainKey: "base", symbol: "USDC" });
  assert.equal(ok.isError, undefined);
  const result = JSON.parse(ok.content[0]?.text ?? "") as FindTokenResult;
  assert.deepEqual(result.matches.map((match) => [match.address, match.verified]), [[BASE_USDC, true], [LOOKALIKE, false]]);
  assert.equal(result.ambiguous, true);
  const bad = await call({ chainKey: "nowhere", symbol: "USDC" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0]?.text ?? "", /chainKey: nowhere is not a known chain/);
});

test("the CLI reads --chain and --symbol into the same request as the MCP tool", () => {
  const request = parseFindToken(findTokenArgs(["--chain", "base", "--symbol", "USDC"]));
  assert.equal(request.chain.key, "base");
  assert.equal(request.symbol, "USDC");
  assert.throws(() => parseFindToken(findTokenArgs(["--chain", "base"])), /symbol/);
  assert.throws(() => parseFindToken(findTokenArgs(["--chain", "nowhere", "--symbol", "USDC"])), /nowhere is not a known chain/);
});

const preload = `
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  process.stderr.write("CALL " + (init.method ?? "GET") + " " + url.host + url.pathname + "\\n");
  if (url.host !== "li.quest") return new Response("no network in tests", { status: 599 });
  return Response.json({ tokens: { 8453: [{ address: "${LOOKALIKE}", symbol: "USDC", decimals: 6, name: "USD Coin" }] } });
};
`;

test("`cli.js find-token` prints the lookup as JSON", async () => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const args = ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, cli, "find-token", "--chain", "base", "--symbol", "USDC"];
  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, args, { env: { PATH: process.env.PATH } }, (error, out, err) => (error ? reject(error) : resolve({ stdout: out, stderr: err })));
  });
  const printed = JSON.parse(stdout) as FindTokenResult;
  assert.deepEqual(printed.matches.map((match) => [match.address, match.source, match.verified]), [[BASE_USDC, "whale", true], [LOOKALIKE, "lifi", false]]);
  assert.deepEqual(stderr.split("\n").filter((line) => line.startsWith("CALL ")), ["CALL GET li.quest/v1/tokens"]);
});

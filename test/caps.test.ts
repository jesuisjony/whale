import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { capsPath, readCaps } from "../src/caps.js";
import { capsToolRequest, parseCapsArgs, runCaps } from "../src/caps-command.js";
import { loadConfig } from "../src/config.js";
import { checkLimits } from "../src/limits.js";
import { createHandler } from "../src/mcp-server.js";
import { spendJournal } from "../src/spend.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/cli.js");

function inDir(run: (dir: string, env: NodeJS.ProcessEnv) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whale-caps-"));
    try {
      await run(dir, { WHALE_CAPS_FILE: path.join(dir, "caps.json") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function cli(args: string[], env: NodeJS.ProcessEnv) {
  const result = spawnSync(process.execPath, [CLI, "caps", ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  return { status: result.status, stderr: result.stderr, report: result.status === 0 ? (JSON.parse(result.stdout) as ReturnType<typeof runCaps>) : null };
}

const limitInput = (chainKey: string, notionalUsd: number) => ({ notionalUsd, slippageBps: 0, leverage: 1, spentTodayUsd: 0, chain: { kind: "evm" as const, chainId: 8453 }, chainKey, liquidity: { source: "caller" as const, usd: null } });

test("with nothing set, show reports every cap unlimited", inDir((_dir, env) => {
  const report = runCaps(env, { action: "show" });
  assert.equal(report.file, env.WHALE_CAPS_FILE);
  for (const view of Object.values(report.caps)) assert.deepEqual([view.value, view.source], ["unlimited", "unset"]);
  assert.deepEqual(report.chains, {});
}));

test("whale caps set, show and clear persist across processes in a 0600 file", inDir((_dir, env) => {
  const set = cli(["set", "--chain", "base", "--per-tx", "10", "--daily", "25"], env);
  assert.equal(set.status, 0, set.stderr);
  assert.equal(statSync(env.WHALE_CAPS_FILE!).mode & 0o777, 0o600);
  assert.equal(cli(["set", "--per-tx", "50", "--bridge-fee-bps", "30", "--perp-leverage", "3"], env).status, 0);
  const shown = cli(["show"], env).report!;
  assert.deepEqual(shown.chains.base, { perTx: { value: 10, unit: "USD", source: "whale caps" }, daily: { value: 25, unit: "USD", source: "whale caps" } });
  assert.deepEqual([shown.caps.perTx.value, shown.caps.bridgeFeeBps.value, shown.caps.perpLeverage.value, shown.caps.daily.value], [50, 30, 3, "unlimited"]);
  const config = loadConfig(env);
  assert.deepEqual([config.maxUsdPerTrade, config.maxBridgeFeeBps, config.maxLeverage, config.dailyUsdCap, config.chainCaps.base], [50, 30, 3, null, { perTx: 10, daily: 25 }]);
  assert.deepEqual(cli(["clear", "--chain", "base"], env).report!.chains, {});
  assert.equal(cli(["show"], env).report!.caps.perTx.value, 50);
  assert.equal(cli(["clear"], env).report!.caps.perTx.value, "unlimited");
  cli(["set", "--chain", "solana", "--daily", "5"], env);
  const cleared = cli(["clear", "--all"], env).report!;
  assert.deepEqual([cleared.chains, cleared.caps.perTx.value], [{}, "unlimited"]);
  assert.deepEqual(readCaps(env.WHALE_CAPS_FILE!), { version: 1, caps: {}, chains: {} });
}));

test("caps set refuses anything but a positive finite number, an unknown chain, and a chain-wide flag on a chain", inDir((_dir, env) => {
  for (const raw of ["0", "-1", "abc", "Infinity", "NaN"]) {
    const result = cli(["set", "--per-tx", raw], env);
    assert.equal(result.status, 1, raw);
    assert.match(result.stderr, /--per-tx must be a positive finite number of USD/, raw);
  }
  assert.match(cli(["set", "--perp-leverage", "51"], env).stderr, /--perp-leverage must be a whole number from 1 to 50/);
  assert.match(cli(["set", "--chain", "atlantis", "--per-tx", "1"], env).stderr, /--chain atlantis is not a known chain/);
  assert.match(cli(["set", "--chain", "base", "--bridge-per-tx", "1"], env).stderr, /--chain takes only --per-tx and --daily/);
  assert.match(cli(["set"], env).stderr, /caps set needs at least one of/);
  assert.match(cli(["set", "--per-tx"], env).stderr, /--per-tx needs a value/);
  assert.match(cli(["set", "--sneaky", "1"], env).stderr, /--sneaky is not a caps flag/);
  assert.throws(() => parseCapsArgs(["drop"]), /usage: caps show/);
  assert.equal(cli(["show"], env).report!.caps.perTx.value, "unlimited", "a refused set wrote nothing");
}));

test("a caps file that is not Whale's refuses to load, so a broken file never reads as unlimited", inDir((_dir, env) => {
  writeFileSync(env.WHALE_CAPS_FILE!, JSON.stringify({ version: 1, caps: { perTx: -5 }, chains: {} }));
  assert.throws(() => loadConfig(env), /is not a Whale caps file: --per-tx must be a positive finite number/);
  writeFileSync(env.WHALE_CAPS_FILE!, "{");
  assert.throws(() => loadConfig(env), /is not a Whale caps file/);
}));

test("an environment cap keeps applying, and the stricter of it and a saved cap wins", inDir((_dir, env) => {
  const withEnv = { ...env, MAX_USD_PER_TRADE: "20" };
  runCaps(withEnv, { action: "set", chain: null, values: { perTx: 50 } });
  assert.equal(loadConfig(withEnv).maxUsdPerTrade, 20);
  const report = runCaps(withEnv, { action: "set", chain: null, values: { perTx: 8 } });
  assert.deepEqual(report.caps.perTx, { value: 8, unit: "USD", source: "env and whale caps" });
  assert.equal(loadConfig(withEnv).maxUsdPerTrade, 8);
  assert.deepEqual(runCaps(withEnv, { action: "clear", chain: null, all: true }).caps.perTx, { value: 20, unit: "USD", source: "env" });
}));

test("set caps refuse with the same text as before, a chain cap names its chain, and cleared caps are unlimited again", inDir((_dir, env) => {
  runCaps(env, { action: "set", chain: null, values: { perTx: 10 } });
  runCaps(env, { action: "set", chain: "base", values: { perTx: 4 } });
  const capped = loadConfig(env);
  assert.deepEqual(checkLimits(capped, limitInput("arbitrum", 11)), { ok: false, reason: "notional exceeds 10 USD" });
  assert.deepEqual(checkLimits(capped, limitInput("base", 5)), { ok: false, reason: "notional exceeds 4 USD on base" });
  assert.deepEqual(checkLimits(capped, limitInput("arbitrum", 9)), { ok: true });
  runCaps(env, { action: "clear", chain: null, all: true });
  assert.deepEqual(checkLimits(loadConfig(env), limitInput("base", 1_000_000)), { ok: true });
}));

test("a chain's daily cap counts only that chain's spend in the journal", async () => {
  const caps = { dailyUsdCap: null, chainCaps: { base: { daily: 10 } } };
  const journal = spendJournal(null, caps, () => "2026-12-07");
  assert.equal(await journal.reserve("b1", 8, undefined, "base"), "reserved");
  assert.equal(await journal.reserve("a1", 500, undefined, "arbitrum"), "reserved");
  assert.equal(await journal.reserve("b2", 3, undefined, "base"), "cap");
  assert.equal(await journal.reserve("b3", 2, undefined, "base"), "reserved");
});

test("the caps MCP tool sets, shows and clears the same file the CLI uses", inDir(async (_dir, env) => {
  const handle = createHandler({ executorUrl: "http://executor", executorAuthToken: null, env });
  const call = async (args: Record<string, unknown>) => {
    const reply = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "caps", arguments: args } })) as { result: { isError?: boolean; content: { text: string }[] } };
    return { error: reply.result.isError === true, text: reply.result.content[0]!.text };
  };
  const set = await call({ action: "set", chain: "solana", perTx: 7, daily: "9" });
  assert.equal(set.error, false, set.text);
  assert.equal(cli(["show"], env).report!.chains.solana!.daily!.value, 9);
  const bad = await call({ action: "set", perTx: 0 });
  assert.deepEqual([bad.error, /--per-tx must be a positive finite number of USD/.test(bad.text)], [true, true]);
  assert.equal((await call({ action: "set", nope: 1 })).error, true);
  const cleared = JSON.parse((await call({ action: "clear", all: true })).text) as ReturnType<typeof runCaps>;
  assert.deepEqual(cleared.chains, {});
  assert.deepEqual(capsToolRequest({ action: "show" }), { action: "show" });
}));

test("the caps file lives in whale's config directory, and an empty environment has none", () => {
  assert.equal(capsPath({ HOME: "/home/a" }), "/home/a/.config/whale/caps.json");
  assert.equal(capsPath({ HOME: "/home/a", XDG_CONFIG_HOME: "/x" }), "/x/whale/caps.json");
  assert.equal(capsPath({}), null);
});

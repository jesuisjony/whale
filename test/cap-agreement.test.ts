import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { perTxRefusal } from "../src/caps.js";
import { runCaps } from "../src/caps-command.js";
import { loadConfig } from "../src/config.js";
import { turnkeySigner, withPolicy } from "../src/managed-signer.js";
import { fileSpendRows } from "../src/spend-file.js";
import { spendJournal } from "../src/spend.js";

test("chain caps survive restart with pending reservations and clear independently", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "whale-cap-agreement-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { WHALE_CAPS_FILE: join(dir, "caps.json") };
  const open = () => {
    const config = loadConfig(env);
    const journal = spendJournal(null, config, () => "2026-12-14", fileSpendRows(join(dir, "spend.json")));
    return {
      check: (chain: string, usd: number) => perTxRefusal(config, chain, usd),
      reserve: (chain: string, key: string, usd: number) => journal.reserve(key, usd, undefined, chain),
    };
  };
  const unset = open();
  assert.equal(unset.check("base", 1000), null);
  assert.equal(await unset.reserve("ethereum", "unset", 1000), "reserved");
  for (const chain of ["base", "arbitrum"]) runCaps(env, { action: "set", chain, values: { perTx: 6, daily: 10 } });
  const capped = open();
  assert.equal(capped.check("base", 6), null);
  assert.match(capped.check("base", 7) ?? "", /exceeds.*base/);
  const attempts = await Promise.all(["first", "second"].map((key) => capped.reserve("base", key, 6)));
  assert.deepEqual(attempts.sort(), ["cap", "reserved"]);
  assert.equal(await capped.reserve("arbitrum", "other", 6), "reserved");
  const restarted = open();
  assert.match(restarted.check("base", 7) ?? "", /exceeds.*base/);
  assert.equal(await restarted.reserve("base", "boundary", 4), "reserved");
  assert.equal(await restarted.reserve("base", "over", 1), "cap");
  runCaps(env, { action: "clear", chain: "base", all: false });
  const cleared = open();
  assert.equal(cleared.check("base", 1000), null);
  assert.equal(await cleared.reserve("base", "cleared", 1000), "reserved");
  assert.match(cleared.check("arbitrum", 7) ?? "", /exceeds.*arbitrum/);
  assert.equal(await cleared.reserve("arbitrum", "still-capped", 5), "cap");
});

test("daily reservations accept the decimal boundary and refuse any further spend", async () => {
  const journal = spendJournal(null, { dailyUsdCap: 0.3 }, () => "2026-12-14");
  assert.equal(await journal.reserve("first", 0.1), "reserved");
  assert.equal(await journal.reserve("second", 0.2), "reserved");
  assert.equal(await journal.reserve("extra", 1e-18), "cap");
});

test("HyperCore preflight leaves headroom above the exact app cap and keeps its independent refusal", () => {
  const unexpected = async () => assert.fail("preflight reached the signing API");
  const inner = turnkeySigner({ signEvm: unexpected, signSolana: unexpected, signEip712: unexpected }, { evm: null, solana: null, hyperliquid: null });
  const order = (p: string) => ({ type: "order" as const, orders: [{ a: 1, b: true, p, s: "1", r: false, t: { limit: { tif: "Ioc" as const } } }], grouping: "na" as const });
  const config = loadConfig({ MAX_USD_PER_TRADE: "100" });
  const check = withPolicy(inner, config).checkHyperliquid;
  assert.ok(check);
  assert.equal(perTxRefusal(config, "hypercore", 100), null);
  assert.ok(perTxRefusal(config, "hypercore", 101));
  check(order("100"));
  check(order("101"));
  assert.throws(() => check(order("200")), /exceeds.*signing policy/);
  withPolicy(inner, loadConfig({})).checkHyperliquid!(order("200"));
});

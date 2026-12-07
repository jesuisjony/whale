import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileSpendRows } from "../src/spend-file.js";
import { spendJournal } from "../src/spend.js";
import { whaleSignerSetup } from "../src/whale-signer.js";

const scratch = () => mkdtempSync(path.join(tmpdir(), "whale-spend-"));

test("the local daily USD total survives a restart, so a new process cannot spend the cap again", async () => {
  const file = path.join(scratch(), "keystore.spend.json");
  let day = "2026-12-03";
  const open = () => spendJournal(null, { dailyUsdCap: 50 }, () => day, fileSpendRows(file));
  const first = open();
  assert.equal(await first.reserve("a", 30), "reserved");
  await first.commit("a");
  const restarted = open();
  assert.equal(await restarted.reserve("b", 30), "cap", "30 USD already spent today counts after the restart");
  assert.equal(await restarted.reserve("a", 1), "exists", "a spent idempotency key is still spent");
  assert.equal(await restarted.reserve("c", 20), "reserved");
  await restarted.release("c");
  assert.equal(await open().reserve("d", 20), "reserved", "a released reservation gives its USD back across restarts");
  day = "2026-12-04";
  assert.equal(await open().reserve("e", 50), "reserved", "a new day starts from zero");
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("a spend file that is not Whale's refuses every reservation instead of starting from zero", async () => {
  const file = path.join(scratch(), "keystore.spend.json");
  writeFileSync(file, JSON.stringify({ version: 1, rows: { a: { usd: -5, day: "2026-12-03", status: "committed", strategyId: "x" } } }));
  await assert.rejects(() => spendJournal(null, { dailyUsdCap: 50 }, () => "2026-12-03", fileSpendRows(file)).reserve("b", 1), /is not a Whale spend file/);
  writeFileSync(file, "{");
  await assert.rejects(() => spendJournal(null, { dailyUsdCap: 50 }, () => "2026-12-03", fileSpendRows(file)).reserve("b", 1), SyntaxError);
});

test("whale-signer setup keeps the spend file beside the keystore and its token", () => {
  const dir = scratch();
  const keystore = path.join(dir, "wallet.json");
  writeFileSync(keystore, JSON.stringify({ evmAddress: `0x${"1".repeat(40)}`, solanaAddress: "So11111111111111111111111111111111111111112" }));
  writeFileSync(path.join(dir, "wallet.token"), "t".repeat(32));
  assert.equal(whaleSignerSetup({ WHALE_SIGNER_KEYSTORE: keystore })?.spendFile, path.join(dir, "wallet.spend.json"));
  assert.equal(readFileSync(keystore, "utf8").includes("spend"), false);
});

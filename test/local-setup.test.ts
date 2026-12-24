import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const moduleUrl = new URL("../../scripts/connect-local.mjs", import.meta.url).href;

test("local registration preserves Cursor entries and refuses ambiguous settings", (t) => {
  const home = mkdtempSync(join(tmpdir(), "whale client "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, ".cursor", "mcp.json");
  const run = (client = "cursor") => spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { connect } from ${JSON.stringify(moduleUrl)};
    console.log(connect(${JSON.stringify(client)}, { command: process.execPath, args: ["a folder/launch.mjs"] }));
  `], { env: { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, PATH: home }, encoding: "utf8" });
  assert.equal(run().stdout.trim(), "true");
  const entry = JSON.parse(readFileSync(file, "utf8")).mcpServers.whale;
  assert.deepEqual(entry, { command: process.execPath, args: ["a folder/launch.mjs"] });
  const previous = { mcpServers: { other: { command: "example" } }, extra: true };
  writeFileSync(file, JSON.stringify(previous));
  assert.equal(run().stdout.trim(), "true");
  const saved = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(saved), { extra: true, mcpServers: { ...previous.mcpServers, whale: entry } });
  assert.equal(run().stdout.trim(), "false");
  assert.equal(readFileSync(file, "utf8"), saved);
  for (const original of ["invalid", "null", '{"mcpServers":[]}', '{"mcpServers":{"whale":{"url":"private-value"}}}']) {
    writeFileSync(file, original);
    const reply = run();
    assert.notEqual(reply.status, 0);
    assert.doesNotMatch(reply.stderr, /private-value/);
    assert.equal(readFileSync(file, "utf8"), original);
  }
  rmSync(file);
  const other = join(home, ".claude.json");
  writeFileSync(other, saved);
  symlinkSync(other, file);
  assert.notEqual(run().status, 0);
  assert.equal(readFileSync(other, "utf8"), saved);
  assert.equal(run("claude").stdout.trim(), "false");
  assert.notEqual(run("codex").status, 0);
});

test("invalid client arguments stop before starting Whale", (t) => {
  const home = mkdtempSync(join(tmpdir(), "whale setup "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const reply = spawnSync(process.execPath, ["scripts/setup-local.mjs", "--client", "unknown"], {
    env: { HOME: home, USERPROFILE: home, PATH: home }, encoding: "utf8",
  });
  assert.equal(reply.status, 2);
  assert.match(reply.stderr, /--client codex\|claude\|cursor/);
  assert.doesNotMatch(reply.stderr, /Starting Whale/);
});

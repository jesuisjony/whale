import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("release metadata, packages and landing page agree", () => {
  const version = readFileSync("version.txt", "utf8").trim();
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(JSON.parse(readFileSync(".release-please-manifest.json", "utf8"))["."], version);
  const config = JSON.parse(readFileSync("release-please-config.json", "utf8"));
  const updates = config.packages["."]["extra-files"] as unknown[];
  for (const file of ["package.json", "web/package.json", "plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json", ".grok-plugin/plugin.json", ".muse-plugin/plugin.json"]) {
    assert.ok(updates.some((entry) => typeof entry === "object" && entry !== null &&
      "type" in entry && entry.type === "json" && "path" in entry && entry.path === file &&
      "jsonpath" in entry && entry.jsonpath === "$.version"), file);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).version, version);
  }
  assert.ok(readFileSync("site/index.html", "utf8").includes(`v${version}</p> <!-- x-release-please-version -->`));
});

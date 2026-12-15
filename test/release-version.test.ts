import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("release metadata, packages and landing page agree", () => {
  const version = readFileSync("version.txt", "utf8").trim();
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(JSON.parse(readFileSync(".release-please-manifest.json", "utf8"))["."], version);
  for (const file of ["package.json", "web/package.json"]) {
    assert.equal(JSON.parse(readFileSync(file, "utf8")).version, version);
  }
  assert.ok(readFileSync("site/index.html", "utf8").includes(`v${version}</p> <!-- x-release-please-version -->`));
});

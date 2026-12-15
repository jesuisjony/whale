import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const revision = "a".repeat(40);
const deployment = "fixture";
const checks = ["network-coverage", "jupiter-route", "jupiter-shared-accounts", "kyber", "delegation-review"];
const reviews = checks.map(check => ({ check, result: "passed", reviewer: "reviewer", evidence: check, deployment, revision }));

function run(rows: unknown[]) {
  return spawnSync(process.execPath, ["scripts/release-evidence.mjs", "-", revision, deployment], {
    input: JSON.stringify({ revision, deployment, reviews: rows }), encoding: "utf8",
  });
}

test("release evidence requires independent records for every check on the same revision and deployment", () => {
  assert.equal(run(reviews).status, 0);
  for (const row of reviews) {
    const rest = reviews.filter(item => item !== row);
    assert.equal(run(rest).status, 1);
    assert.equal(run([...reviews, row]).status, 1);
    for (const change of [{ revision: "stale" }, { result: "pending" }, { deployment: "other" }, { reviewer: " " }, { evidence: "" }]) {
      assert.equal(run([...rest, { ...row, ...change }]).status, 1);
    }
  }
});

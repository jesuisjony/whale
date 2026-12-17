import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const revision = "a".repeat(40);
const deployment = "fixture";
const legacy = ["network-coverage", "jupiter-route", "jupiter-shared-accounts", "kyber", "delegation-review"];
const checks = [...legacy, "live-disabled", "enclave-coverage", "router-review", "accounting-review", "onboarding-parity", "testnet", "evm-fork", "solana-clone", "atomic-settlement", "public-probes", "rollback-rehearsal"];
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

test("unrecognized records and reused evidence cannot satisfy independent review", () => {
  assert.equal(run([...reviews, null]).status, 1);
  assert.equal(run([...reviews, { ...reviews[0], check: "unknown", result: "failed" }]).status, 1);
  assert.equal(run([{ ...reviews[0], evidence: " kyber " }, ...reviews.slice(1)]).status, 1);
  const result = run([{ ...reviews[0], reviewer: { name: "private-fixture" } }, ...reviews.slice(1)]);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr + result.stdout, /private-fixture/);
});

test("legacy route and delegation evidence alone leaves live risks unresolved", () => {
  const result = run(reviews.filter(row => legacy.includes(row.check)));
  assert.equal(result.status, 1);
  for (const check of checks.filter(name => !legacy.includes(name))) {
    assert.ok(result.stderr.includes(check));
  }
});

test("the read-only workflow rejects stale metadata and incomplete quotes", () => {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--test", "scripts/readiness.test.mjs"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { allBenchmarkTasks, runBenchmarks } from "../src/bench.js";
import {
  SkipBenchmarkError,
  assertSafeBenchmarkEnv,
  measureTask,
  parseBenchArgs,
  selectTasks,
  type BenchmarkTask,
} from "../src/bench/runner.js";
import { compareReports, formatTable, percentile, summarizeSamples, type BenchmarkReport } from "../src/bench/stats.js";

test("percentile and summarizeSamples compute exact summary statistics", () => {
  assert.equal(percentile([42], 50), 42);
  assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
  const stats = summarizeSamples([50, 10, 40, 20, 30]);
  assert.deepEqual(stats, {
    minMs: 10,
    p50Ms: 30,
    p95Ms: 48,
    p99Ms: 49.6,
    maxMs: 50,
    meanMs: 30,
  });
  assert.throws(() => summarizeSamples([]), /empty/);
});

test("assertSafeBenchmarkEnv refuses WHALE_BROADCAST=true and forces false", () => {
  assert.throws(() => assertSafeBenchmarkEnv({ WHALE_BROADCAST: "true" }), /WHALE_BROADCAST=true/);
  const safe = assertSafeBenchmarkEnv({ PATH: "/usr/bin" });
  assert.equal(safe.WHALE_BROADCAST, "false");
});

test("parseBenchArgs parses flags and rejects invalid values", () => {
  assert.deepEqual(parseBenchArgs([]), {
    mode: "offline",
    format: "table",
    filters: [],
    iterations: null,
    warmup: null,
    outPath: null,
    comparePath: null,
    list: false,
  });
  assert.deepEqual(parseBenchArgs(["--mode", "all", "--json", "--filter", "quote,swap", "--iterations", "10", "--warmup", "0", "--out", "a.json", "--compare", "b.json", "--list"]), {
    mode: "all",
    format: "json",
    filters: ["quote", "swap"],
    iterations: 10,
    warmup: 0,
    outPath: "a.json",
    comparePath: "b.json",
    list: true,
  });
  assert.throws(() => parseBenchArgs(["--mode", "mainnet"]), /--mode/);
  assert.throws(() => parseBenchArgs(["--iterations", "0"]), /--iterations/);
  assert.throws(() => parseBenchArgs(["--format", "yaml"]), /--format/);
  assert.throws(() => parseBenchArgs(["--nope"]), /unknown option/);
});

test("measureTask tracks ok, errors, workCount, skips, and always runs teardown", async () => {
  let tornDown = false;
  const okTask: BenchmarkTask = {
    id: "unit:ok",
    category: "quote",
    surface: "core",
    mode: "offline",
    defaultIterations: 5,
    defaultWarmup: 1,
    async run() {
      return 2;
    },
    async teardown() {
      tornDown = true;
    },
  };
  const okResult = await measureTask(okTask, { env: { WHALE_BROADCAST: "false" } });
  assert.equal(okResult.status, "ok");
  assert.equal(okResult.ok, 5);
  assert.equal(okResult.errors, 0);
  assert.equal(okResult.workCount, 10);
  assert.ok(okResult.stats !== null && okResult.stats.p50Ms >= 0);
  assert.equal(tornDown, true);

  let skipTornDown = false;
  const skipTask: BenchmarkTask = {
    id: "unit:skip",
    category: "quote",
    surface: "live",
    mode: "live",
    defaultIterations: 3,
    defaultWarmup: 0,
    async setup() {
      throw new SkipBenchmarkError("missing key");
    },
    async run() {
      return 1;
    },
    async teardown() {
      skipTornDown = true;
    },
  };
  const skipResult = await measureTask(skipTask, { env: { WHALE_BROADCAST: "false" } });
  assert.equal(skipResult.status, "skipped");
  assert.equal(skipResult.reason, "missing key");
  assert.equal(skipResult.stats, null);
  assert.equal(skipTornDown, true);

  const zeroWorkTask: BenchmarkTask = {
    id: "unit:zero-work",
    category: "quote",
    surface: "core",
    mode: "offline",
    defaultIterations: 2,
    defaultWarmup: 0,
    async run() {
      return 0;
    },
  };
  const failed = await measureTask(zeroWorkTask, { env: { WHALE_BROADCAST: "false" } });
  assert.equal(failed.status, "failed");
  assert.equal(failed.errors, 2);
});

test("compareReports and formatTable produce readable output and deltas", () => {
  const makeReport = (p50: number, p95: number): BenchmarkReport => ({
    schemaVersion: 1,
    timestamp: "2026-12-11T00:00:00.000Z",
    mode: "offline",
    broadcast: false,
    host: { nodeVersion: "v22.0.0", platform: "linux", arch: "x64", cpuCount: 4, loadAvg: [0.1, 0.1, 0.1] },
    results: [
      {
        id: "quote:core-race",
        category: "quote",
        surface: "core",
        mode: "offline",
        status: "ok",
        iterations: 10,
        warmup: 2,
        ok: 10,
        errors: 0,
        workCount: 10,
        stats: { minMs: p50 * 0.8, p50Ms: p50, p95Ms: p95, p99Ms: p95, maxMs: p95, meanMs: p50 },
      },
    ],
  });
  const baseline = makeReport(10, 20);
  const current = makeReport(8, 15);
  const cmp = compareReports(baseline, current);
  assert.equal(cmp.length, 1);
  assert.equal(cmp[0]?.p50DeltaMs, -2);
  assert.equal(cmp[0]?.p50DeltaPct, -20);
  assert.equal(cmp[0]?.p95DeltaMs, -5);
  assert.equal(cmp[0]?.p95DeltaPct, -25);
  current.comparison = cmp;
  const table = formatTable(current);
  assert.match(table, /quote:core-race/);
  assert.match(table, /comparison:/);
  assert.match(table, /-20%/);
});

test("offline benchmark suite runs end-to-end across core operations and surfaces in dry-run", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "whale-bench-"));
  const outPath = path.join(dir, "baseline.json");
  try {
    const tasks = allBenchmarkTasks();
    const offline = selectTasks(tasks, { mode: "offline", filters: [] });
    const categories = new Set(offline.map((task) => task.category));
    for (const required of ["quote", "swap", "transfer", "portfolio", "token", "verify", "dispatch"] as const) {
      assert.ok(categories.has(required), `missing offline category ${required}`);
    }
    const report = await runBenchmarks(
      parseBenchArgs(["--mode", "offline", "--iterations", "2", "--warmup", "0", "--out", outPath]),
      { ...process.env, WHALE_BROADCAST: "false" },
      tasks,
    );
    assert.equal(report.broadcast, false);
    assert.equal(report.results.length, offline.length);
    for (const row of report.results) {
      assert.equal(row.status, "ok", `${row.id} failed: ${row.reason ?? "unknown"}`);
      assert.equal(row.errors, 0, `${row.id} had errors`);
      assert.ok(row.workCount > 0, `${row.id} did no work`);
      assert.ok(row.stats !== null && row.stats.minMs <= row.stats.p50Ms && row.stats.p50Ms <= row.stats.maxMs);
    }
    const written = JSON.parse(readFileSync(outPath, "utf8")) as BenchmarkReport;
    assert.equal(written.results.length, offline.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live token benchmark fails when the vendor endpoint is unreachable instead of succeeding on built-in matches", async () => {
  const report = await runBenchmarks(
    parseBenchArgs(["--mode", "live", "--filter", "live:token-find-lifi", "--iterations", "1", "--warmup", "0"]),
    { ...process.env, WHALE_BROADCAST: "false", LIFI_API_BASE: "http://127.0.0.1:1" },
  );
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0]?.status, "failed");
  assert.equal(report.results[0]?.errors, 1);
});

import { cpus, loadavg } from "node:os";
import { performance } from "node:perf_hooks";
import { commandErrorText } from "../command-callers.js";
import {
  summarizeSamples,
  summarizePaper,
  type PaperSample,
  type PaperPath,
  type BenchmarkCategory,
  type BenchmarkMode,
  type BenchmarkReport,
  type BenchmarkResult,
  type BenchmarkRunMode,
  type BenchmarkSurface,
  type HostInfo,
} from "./stats.js";

export type BenchFormat = "table" | "json";

export type BenchOptions = {
  mode: BenchmarkRunMode;
  format: BenchFormat;
  filters: string[];
  iterations: number | null;
  warmup: number | null;
  outPath: string | null;
  comparePath: string | null;
  list: boolean;
};

export type BenchmarkContext = {
  env: NodeJS.ProcessEnv;
};

export type BenchmarkTask = {
  id: string;
  category: BenchmarkCategory;
  surface: BenchmarkSurface;
  mode: BenchmarkMode;
  defaultIterations: number;
  defaultWarmup: number;
  setup?: (ctx: BenchmarkContext) => Promise<void>;
  teardown?: () => Promise<void>;
} & (
  | { paper?: never; run: (iteration: number) => Promise<number> }
  | { paper: PaperPath; category: "paper"; mode: "offline"; run: (iteration: number) => Promise<PaperSample> }
);

export class SkipBenchmarkError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SkipBenchmarkError";
  }
}

export function assertSafeBenchmarkEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.WHALE_BROADCAST === "true") {
    throw new Error("benchmarks refuse WHALE_BROADCAST=true; unset it or set WHALE_BROADCAST=false");
  }
  return { ...env, WHALE_BROADCAST: "false" };
}

function parsePositiveInt(raw: string | undefined, flag: string, allowZero = false): number {
  if (raw === undefined || !/^\d+$/.test(raw)) throw new Error(`${flag} must be a non-negative integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || (allowZero ? value < 0 : value < 1)) {
    throw new Error(`${flag} must be ${allowZero ? "0 or more" : "1 or more"}`);
  }
  return value;
}

export function parseBenchArgs(argv: readonly string[]): BenchOptions {
  let mode: BenchmarkRunMode = "offline";
  let format: BenchFormat = "table";
  const filters: string[] = [];
  let iterations: number | null = null;
  let warmup: number | null = null;
  let outPath: string | null = null;
  let comparePath: string | null = null;
  let list = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      format = "json";
    } else if (arg === "--list") {
      list = true;
    } else if (arg === "--mode") {
      const value = argv[++i];
      if (value !== "offline" && value !== "live" && value !== "all") throw new Error("--mode must be offline, live, or all");
      mode = value;
    } else if (arg === "--format") {
      const value = argv[++i];
      if (value !== "table" && value !== "json") throw new Error("--format must be table or json");
      format = value;
    } else if (arg === "--filter") {
      const value = argv[++i];
      if (!value) throw new Error("--filter needs a value");
      for (const token of value.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean)) filters.push(token);
    } else if (arg === "--iterations") {
      iterations = parsePositiveInt(argv[++i], "--iterations", false);
    } else if (arg === "--warmup") {
      warmup = parsePositiveInt(argv[++i], "--warmup", true);
    } else if (arg === "--out") {
      const value = argv[++i];
      if (!value) throw new Error("--out needs a file path");
      outPath = value;
    } else if (arg === "--compare") {
      const value = argv[++i];
      if (!value) throw new Error("--compare needs a file path");
      comparePath = value;
    } else {
      throw new Error(`unknown option ${arg}`);
    }
  }
  return { mode, format, filters, iterations, warmup, outPath, comparePath, list };
}

export function selectTasks(tasks: readonly BenchmarkTask[], options: Pick<BenchOptions, "mode" | "filters">): BenchmarkTask[] {
  return tasks.filter((task) => {
    if (options.mode !== "all" && task.mode !== options.mode) return false;
    if (options.filters.length === 0) return true;
    const haystack = `${task.id} ${task.category} ${task.surface} ${task.mode}`.toLowerCase();
    return options.filters.some((needle) => haystack.includes(needle));
  });
}

function boundedReason(env: NodeJS.ProcessEnv, error: unknown): string {
  return commandErrorText(env, error).slice(0, 200);
}

export async function measureTask(
  task: BenchmarkTask,
  ctx: BenchmarkContext,
  overrides: { iterations?: number | null; warmup?: number | null } = {},
): Promise<BenchmarkResult> {
  const iterations = overrides.iterations ?? task.defaultIterations;
  const warmup = overrides.warmup ?? task.defaultWarmup;
  const base = { id: task.id, category: task.category, surface: task.surface, mode: task.mode, iterations, warmup };

  const samples: PaperSample[] = [];
  function result(fields: Omit<BenchmarkResult, keyof typeof base>): BenchmarkResult {
    return { ...base, ...fields, ...(task.paper ? { paper: summarizePaper(task.paper, samples) } : {}) };
  }

  try {
    if (task.setup) await task.setup(ctx);
    for (let i = 0; i < warmup; i += 1) {
      const worked = await task.run(-(i + 1));
      if (typeof worked === "number" ? !(worked > 0) : worked.outcome === "failure") throw new Error("warmup iteration performed no work");
    }
    const samplesMs: number[] = [];
    let ok = 0;
    let errors = 0;
    let workCount = 0;
    let firstError: string | undefined;

    for (let i = 0; i < iterations; i += 1) {
      const started = performance.now();
      try {
        const worked = await task.run(i);
        const elapsed = performance.now() - started;
        if (typeof worked !== "number") {
          if (worked.outcome === "failure") throw new Error("paper replay failed");
          samples.push(worked);
          if (worked.outcome !== "fill") continue;
        } else if (!(worked > 0)) throw new Error("iteration performed no work");
        samplesMs.push(elapsed);
        ok += 1;
        workCount += typeof worked === "number" ? worked : 1;
      } catch (error) {
        if (error instanceof SkipBenchmarkError) {
          return result({ status: "skipped", ok, errors, workCount, stats: null, reason: error.message.slice(0, 200) });
        }
        errors += 1;
        firstError ??= boundedReason(ctx.env, error);
      }
    }

    if (ok === 0 && !errors) {
      return result({ status: "skipped", ok, errors, workCount, stats: null });
    }
    if (ok === 0) {
      return result({ status: "failed", ok, errors, workCount, stats: null, reason: firstError ?? "all iterations failed" });
    }
    const status = errors > 0 ? "failed" : "ok";
    return result({
      status,
      ok,
      errors,
      workCount,
      stats: summarizeSamples(samplesMs),
      ...(firstError ? { reason: firstError } : {}),
    });
  } catch (error) {
    if (error instanceof SkipBenchmarkError) {
      return result({ status: "skipped", ok: 0, errors: 0, workCount: 0, stats: null, reason: error.message.slice(0, 200) });
    }
    return result({ status: "failed", ok: 0, errors: 1, workCount: 0, stats: null, reason: boundedReason(ctx.env, error) });
  } finally {
    if (task.teardown) await task.teardown().catch(() => undefined);
  }
}

export function hostInfo(): HostInfo {
  return {
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    cpuCount: cpus().length,
    loadAvg: loadavg().map((value) => Math.round(value * 100) / 100),
  };
}

export async function runSuite(tasks: readonly BenchmarkTask[], options: BenchOptions, rawEnv: NodeJS.ProcessEnv = process.env): Promise<BenchmarkReport> {
  const env = assertSafeBenchmarkEnv(rawEnv);
  const selected = selectTasks(tasks, options);
  const results: BenchmarkResult[] = [];
  for (const task of selected) {
    results.push(await measureTask(task, { env }, { iterations: options.iterations, warmup: options.warmup }));
  }
  const timestamp = new Date().toISOString();
  return {
    schemaVersion: 1,
    timestamp,
    ...(results.some((row) => row.paper) ? { paperDayUtc: timestamp.slice(0, 10) } : {}),
    mode: options.mode,
    broadcast: false,
    host: hostInfo(),
    results,
  };
}

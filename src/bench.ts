import { readFileSync, writeFileSync } from "node:fs";
import { liveTasks } from "./bench/live.js";
import { offlineTasks } from "./bench/offline.js";
import { parseBenchArgs, runSuite, selectTasks, type BenchOptions, type BenchmarkTask } from "./bench/runner.js";
import { compareReports, formatTable, type BenchmarkReport } from "./bench/stats.js";

export function allBenchmarkTasks(): BenchmarkTask[] {
  return [...offlineTasks(), ...liveTasks()];
}

export async function runBenchmarks(
  options: BenchOptions,
  env: NodeJS.ProcessEnv = process.env,
  tasks: readonly BenchmarkTask[] = allBenchmarkTasks(),
): Promise<BenchmarkReport> {
  const report = await runSuite(tasks, options, env);
  if (options.comparePath) {
    const baseline = JSON.parse(readFileSync(options.comparePath, "utf8")) as BenchmarkReport;
    report.comparison = compareReports(baseline, report);
  }
  if (options.outPath) {
    writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  return report;
}

export async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const options = parseBenchArgs(argv);
  const tasks = allBenchmarkTasks();
  if (options.list) {
    const selected = selectTasks(tasks, options);
    const payload = selected.map((task) => ({
      id: task.id,
      category: task.category,
      surface: task.surface,
      mode: task.mode,
      defaultIterations: task.defaultIterations,
      defaultWarmup: task.defaultWarmup,
    }));
    if (options.format === "json") {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      for (const item of payload) {
        process.stdout.write(`${item.id.padEnd(28)} ${item.category.padEnd(10)} ${item.surface.padEnd(9)} ${item.mode.padEnd(8)} iters=${item.defaultIterations} warmup=${item.defaultWarmup}\n`);
      }
    }
    return 0;
  }
  const report = await runBenchmarks(options, env, tasks);
  if (options.format === "json") {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatTable(report));
  }
  return report.results.some((row) => row.status === "failed") ? 1 : 0;
}

if ((process.argv[1] ?? "").endsWith("bench.js")) {
  main()
    .then((code) => {
      process.exit(code);
    })
    .catch((error: unknown) => {
      process.stderr.write(`whale bench: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
}

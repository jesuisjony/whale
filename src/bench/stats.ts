export type BenchmarkCategory = "paper" | "quote" | "swap" | "transfer" | "portfolio" | "token" | "verify" | "dispatch";
export type BenchmarkSurface = "core" | "cli" | "mcp" | "executor" | "live";
export type BenchmarkMode = "offline" | "live";
export type BenchmarkRunMode = BenchmarkMode | "all";
export type BenchmarkStatus = "ok" | "skipped" | "failed";

export type LatencyStats = {
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
};

export type PaperPath = {
  strategy: "lee" | "fomo" | "ichiro";
  phase: "cold" | "warm";
};

export type PaperSample = {
  outcome: "fill" | "skip" | "unpriced" | "failure";
  queueMs: number;
  quoteMs: number;
  quoteAgeMs: number | null;
};

export function summarizePaper(path: PaperPath, samples: readonly PaperSample[]) {
  const ages = samples.flatMap((sample) => sample.quoteAgeMs ?? []);
  return {
    ...path,
    skips: samples.filter(({ outcome }) => outcome === "skip" || outcome === "unpriced").length,
    unpriced: samples.filter(({ outcome }) => outcome === "unpriced").length,
    queue: samples.length ? summarizeSamples(samples.map((sample) => sample.queueMs)) : null,
    quote: samples.length ? summarizeSamples(samples.map((sample) => sample.quoteMs), 6) : null,
    quoteAge: ages.length ? summarizeSamples(ages) : null,
  };
}

export type BenchmarkResult = {
  id: string;
  category: BenchmarkCategory;
  surface: BenchmarkSurface;
  mode: BenchmarkMode;
  status: BenchmarkStatus;
  iterations: number;
  warmup: number;
  ok: number;
  errors: number;
  workCount: number;
  stats: LatencyStats | null;
  reason?: string;
  paper?: ReturnType<typeof summarizePaper>;
};

export type HostInfo = {
  nodeVersion: string;
  platform: string;
  arch: string;
  cpuCount: number;
  loadAvg: number[];
};

export type ComparisonRow = {
  id: string;
  baselineP50Ms: number;
  currentP50Ms: number;
  p50DeltaMs: number;
  p50DeltaPct: number;
  baselineP95Ms: number;
  currentP95Ms: number;
  p95DeltaMs: number;
  p95DeltaPct: number;
};

export type BenchmarkReport = {
  schemaVersion: 1;
  timestamp: string;
  mode: BenchmarkRunMode;
  broadcast: false;
  host: HostInfo;
  results: BenchmarkResult[];
  paperDayUtc?: string;
  comparison?: ComparisonRow[];
};

function roundMs(value: number, decimals = 3): number {
  return Math.round(value * 10 ** decimals) / 10 ** decimals;
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new Error("cannot compute percentile of empty samples");
  if (sorted.length === 1) return sorted[0]!;
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const weight = rank - low;
  return sorted[low]! * (1 - weight) + sorted[high]! * weight;
}

export function summarizeSamples(samplesMs: readonly number[], decimals = 3): LatencyStats {
  if (samplesMs.length === 0) throw new Error("cannot summarize empty samples");
  const round = (ms: number) => roundMs(ms, decimals);
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  return {
    minMs: round(sorted[0]!),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    p99Ms: round(percentile(sorted, 99)),
    maxMs: round(sorted[sorted.length - 1]!),
    meanMs: round(sum / sorted.length),
  };
}

function deltaPct(baseline: number, current: number): number {
  if (baseline === 0) return current === 0 ? 0 : 100;
  return Math.round(((current - baseline) / baseline) * 1000) / 10;
}

export function compareReports(baseline: BenchmarkReport, current: BenchmarkReport): ComparisonRow[] {
  const baseById = new Map(baseline.results.filter((row) => row.status === "ok" && row.stats !== null).map((row) => [row.id, row.stats!]));
  const rows: ComparisonRow[] = [];
  for (const row of current.results) {
    if (row.status !== "ok" || !row.stats) continue;
    const prev = baseById.get(row.id);
    if (!prev) continue;
    rows.push({
      id: row.id,
      baselineP50Ms: prev.p50Ms,
      currentP50Ms: row.stats.p50Ms,
      p50DeltaMs: roundMs(row.stats.p50Ms - prev.p50Ms),
      p50DeltaPct: deltaPct(prev.p50Ms, row.stats.p50Ms),
      baselineP95Ms: prev.p95Ms,
      currentP95Ms: row.stats.p95Ms,
      p95DeltaMs: roundMs(row.stats.p95Ms - prev.p95Ms),
      p95DeltaPct: deltaPct(prev.p95Ms, row.stats.p95Ms),
    });
  }
  return rows;
}

function fmt(value: number | undefined): string {
  if (value === undefined) return "-";
  return value.toFixed(value > 0 && value < 0.001 ? 6 : 3);
}

function fmtSigned(value: number, suffix: string): string {
  return `${value >= 0 ? "+" : ""}${value}${suffix}`;
}

function renderGrid(headers: readonly string[], rows: readonly string[][], rightAlign: ReadonlySet<number>): string {
  const widths = headers.map((header, col) => Math.max(header.length, ...rows.map((row) => (row[col] ?? "").length)));
  const formatRow = (cells: readonly string[]) =>
    cells
      .map((cell, col) => (rightAlign.has(col) ? cell.padStart(widths[col]!) : cell.padEnd(widths[col]!)))
      .join("  ");
  const rule = widths.map((width) => "-".repeat(width)).join("  ");
  return [formatRow(headers), rule, ...rows.map(formatRow)].join("\n");
}

export function formatTable(report: BenchmarkReport): string {
  const header = `whale bench (${report.mode}, broadcast=${report.broadcast}, node=${report.host.nodeVersion}, cpus=${report.host.cpuCount}, load=${report.host.loadAvg.map((v) => v.toFixed(2)).join(",")})`;
  const columns = ["id", "category", "surface", "status", "ok/n", "min ms", "p50 ms", "p95 ms", "p99 ms", "max ms", "mean ms"];
  const rows = report.results.map((row) => [
    row.id,
    row.category,
    row.surface,
    row.status,
    `${row.ok}/${row.iterations}`,
    fmt(row.stats?.minMs),
    fmt(row.stats?.p50Ms),
    fmt(row.stats?.p95Ms),
    fmt(row.stats?.p99Ms),
    fmt(row.stats?.maxMs),
    fmt(row.stats?.meanMs),
  ]);
  const lines = [header, "", renderGrid(columns, rows, new Set([4, 5, 6, 7, 8, 9, 10]))];
  const paperRows = report.results.flatMap(({ id, errors, paper }) => paper ? [[
    id, String(errors), String(paper.skips), String(paper.unpriced),
    ...[paper.queue, paper.quote, paper.quoteAge].flatMap((stats) => [fmt(stats?.p50Ms), fmt(stats?.p95Ms)]),
  ]] : []);
  if (paperRows.length) {
    const headers = ["id", "failures", "skips", "unpriced", "queue p50", "queue p95", "quote p50", "quote p95", "age p50", "age p95"];
    lines.push("", `paper ${report.paperDayUtc} UTC (ms)`, renderGrid(headers, paperRows, new Set([1, 2, 3, 4, 5, 6, 7, 8, 9])));
  }
  const notes = report.results.filter((row) => row.reason).map((row) => `  ${row.id} (${row.status}): ${row.reason}`);
  if (notes.length > 0) lines.push("", "notes:", ...notes);
  if (report.comparison && report.comparison.length > 0) {
    const cmpCols = ["id", "base p50", "curr p50", "delta p50", "base p95", "curr p95", "delta p95"];
    const cmpRows = report.comparison.map((row) => [
      row.id,
      fmt(row.baselineP50Ms),
      fmt(row.currentP50Ms),
      `${fmtSigned(row.p50DeltaMs, "ms")} (${fmtSigned(row.p50DeltaPct, "%")})`,
      fmt(row.baselineP95Ms),
      fmt(row.currentP95Ms),
      `${fmtSigned(row.p95DeltaMs, "ms")} (${fmtSigned(row.p95DeltaPct, "%")})`,
    ]);
    lines.push("", "comparison:", renderGrid(cmpCols, cmpRows, new Set([1, 2, 3, 4, 5, 6])));
  }
  return `${lines.join("\n")}\n`;
}

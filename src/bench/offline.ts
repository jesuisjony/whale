import { offlineCoreTasks } from "./offline-core.js";
import { offlineSurfaceTasks } from "./offline-surfaces.js";
import { paperTasks } from "./paper.js";
import type { BenchmarkTask } from "./runner.js";

export function offlineTasks(): BenchmarkTask[] {
  return [...offlineCoreTasks(), ...offlineSurfaceTasks(), ...paperTasks()];
}

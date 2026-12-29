import { setTimeout as sleep } from "node:timers/promises";

export const EXECUTOR_LOCK_SQL = "SELECT pg_try_advisory_lock($1) AS locked";
export const EXECUTOR_LOCK_KEY = 74_104;

export function lockAcquired(rows: readonly { locked?: unknown }[]): boolean {
  return rows[0]?.locked === true;
}

type LockOptions = {
  timeoutMs?: number;
  retryMs?: number;
  onWait?: () => void;
};

function milliseconds(name: string, override: number | undefined, fallback: number): number {
  const value = override ?? Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`${name} must be a positive integer within the timer range`);
  }
  return value;
}

export async function acquireExecutorLock(
  databaseUrl: string,
  onLost: (error: Error) => void = (error) => console.error(JSON.stringify({ executorLockLost: String(error) })),
  options: LockOptions = {},
): Promise<() => Promise<void>> {
  const timeoutMs = milliseconds("EXECUTOR_LOCK_TIMEOUT_MS", options.timeoutMs, 25_000);
  const retryMs = milliseconds("EXECUTOR_LOCK_RETRY_MS", options.retryMs, 1_000);
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: databaseUrl });
  client.on("error", onLost);
  try {
    await client.connect();
    const deadline = performance.now() + timeoutMs;
    let waiting = false;
    for (;;) {
      const result = await client.query<{ locked: boolean }>(EXECUTOR_LOCK_SQL, [EXECUTOR_LOCK_KEY]);
      if (lockAcquired(result.rows)) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new Error("another executor already holds the boot lock; refusing to start a second replica");
      }
      if (!waiting) options.onWait?.();
      waiting = true;
      await sleep(Math.min(retryMs, remaining));
    }
  } catch (error) {
    await client.end();
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await client.query("SELECT pg_advisory_unlock($1)", [EXECUTOR_LOCK_KEY]).catch(() => undefined);
    await client.end();
  };
}

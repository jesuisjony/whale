import pg from "pg";
import { MIGRATIONS_DIR, migrate } from "./db/migrate.js";
import { buildGateway } from "./gateway/app.js";
import { loadGatewayConfig } from "./gateway/config.js";
import { executorClient } from "./gateway/executor-client.js";
import { applyDueChanges } from "./gateway/policy-changes.js";
import { WEB_DIST_DIR } from "./gateway/static.js";
import { oneAtATime, settleStaleSends } from "./gateway/send-ledger.js";
import { deliverDue } from "./gateway/webhooks.js";

const config = loadGatewayConfig();
const applied = await migrate(config.databaseUrl, MIGRATIONS_DIR);
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
const app = await buildGateway({ config, pool, webDir: WEB_DIST_DIR });
if (applied.length > 0) app.log.info({ applied }, "migrations applied");
await app.listen({ host: "0.0.0.0", port: config.port });

const sweep = setInterval(() => {
  applyDueChanges(pool).catch((error: unknown) => app.log.warn({ err: error }, "policy sweep failed"));
}, 60_000);
sweep.unref();
const deliveries = setInterval(() => {
  deliverDue(pool, config.secret).catch((error: unknown) => app.log.warn({ err: error }, "webhook delivery failed"));
}, 15_000);
deliveries.unref();
const executor = config.executor ? executorClient(config.executor) : null;
const settle = executor
  ? oneAtATime(() =>
      settleStaleSends(pool, executor, undefined, (error: unknown) => app.log.warn({ err: error }, "send report failed")).catch((error: unknown) => app.log.warn({ err: error }, "send settlement failed")),
    )
  : null;
const settlements = setInterval(() => settle?.(), 30_000);
settlements.unref();

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearInterval(sweep);
  clearInterval(deliveries);
  clearInterval(settlements);
  await Promise.race([app.close(), new Promise((resolve) => setTimeout(resolve, 10_000).unref())]);
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());

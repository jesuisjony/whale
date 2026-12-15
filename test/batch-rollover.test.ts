import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

type Batch = { tenant: string; venue: string; leverage: string; order: string; day: string };

function rehearsal(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS attempts(
      tenant TEXT NOT NULL, venue TEXT NOT NULL, leverage TEXT NOT NULL,
      order_hash TEXT NOT NULL, day TEXT NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(tenant, venue, order_hash)
    ) STRICT`);
  return {
    reserve(batch: Batch) {
      const { tenant, venue, leverage, order, day } = batch;
      db.prepare("INSERT INTO attempts VALUES (?, ?, ?, ?, ?, 'pending')")
        .run(tenant, venue, leverage, order, day);
    },
    reconcile(batch: Batch, leverageConfirmed: boolean, orderConfirmed: boolean, debited: boolean) {
      const { tenant, venue, leverage, order, day } = batch;
      if (!leverageConfirmed || !orderConfirmed || !debited) return false;
      return db.prepare(`UPDATE attempts SET state = 'matched'
        WHERE tenant = ? AND venue = ? AND leverage = ? AND order_hash = ?
        AND day = ? AND state = 'pending'`).run(tenant, venue, leverage, order, day).changes === 1;
    },
    close: () => db.close(),
  };
}

test("offline batch marker survives restart, rollover and competing writers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "batch-review-"));
  const file = join(dir, "attempts.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = rehearsal(file);
  const batch = { tenant: "a", venue: "sandbox", leverage: "l1", order: "o1", day: "2026-12-31" };
  first.reserve(batch);
  first.close();

  const next = rehearsal(file);
  const rival = rehearsal(file);
  t.after(() => { next.close(); rival.close(); });
  const tomorrow = { ...batch, day: "2027-01-01" };
  assert.throws(() => rival.reserve(tomorrow), /UNIQUE/);
  assert.throws(() => next.reserve({ ...tomorrow, leverage: "l2" }), /UNIQUE/);
  for (const field of Object.keys(batch)) {
    assert.equal(next.reconcile({ ...batch, [field]: "different" }, true, true, true), false);
  }
  for (let mask = 0; mask < 7; mask++) {
    assert.equal(next.reconcile(batch, !!(mask & 1), !!(mask & 2), !!(mask & 4)), false);
  }
  assert.equal(rival.reconcile(batch, true, true, true), true);
  assert.equal(next.reconcile(batch, true, true, true), false);
  assert.throws(() => rival.reserve(tomorrow), /UNIQUE/);
  next.reserve({ ...tomorrow, tenant: "b" });
  next.reserve({ ...tomorrow, venue: "other-sandbox" });
});

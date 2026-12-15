import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { previewHostedOrder, type PreviewGrant } from "../src/signing-policy/hosted-perp-preview.js";
import { hypercoreSellKey } from "../src/signing-policy/hypercore.js";
import type { OrderAction } from "../src/hyperliquid.js";

test("hosted preflight is explicitly offline and rejects wrong scope or incomplete policy", () => {
  const vectors = JSON.parse(readFileSync("signer/vectors/hypercore.json", "utf8"));
  const order: OrderAction = vectors.cases.find((v: { job: { action: OrderAction }; expect: string }) =>
    v.expect === "signed" && v.job.action.type === "order" && v.job.action.orders.every(row => row.b)
  ).job.action;
  const asset = order.orders[0].a;
  const limits = {
    maxOrderUsd: Math.ceil(order.orders.reduce((sum, row) => sum + Number(row.s) * Number(row.p), 0)),
    maxLeverage: order.orders.length,
    sellLimits: { [hypercoreSellKey(asset)]: BigInt(order.orders.length) },
  };
  const grant: PreviewGrant = { state: "active", tenant: "fixture", revision: "current", asset, expiresAt: 2, limits };
  const request = { mode: "dry_run", revision: grant.revision, order };
  const ctx = { tenant: grant.tenant, grant, now: 1 };
  assert.throws(() => previewHostedOrder(request, ctx));
  const enabled = { ...ctx, enabled: true };
  assert.deepEqual(previewHostedOrder(request, enabled), {
    mode: "dry_run", status: "policy_checked", signed: false, submitted: false,
  });
  assert.throws(() => previewHostedOrder({ ...request, mode: "submit" }, enabled));
  assert.throws(() => previewHostedOrder({ ...request, revision: "old" }, enabled));
  assert.throws(() => previewHostedOrder(request, { ...enabled, tenant: "other" }));
  assert.throws(() => previewHostedOrder(request, { ...enabled, now: grant.expiresAt }));
  assert.throws(() => previewHostedOrder(request, { ...enabled, grant: { ...grant, state: "revoked" } }));
  assert.throws(() => previewHostedOrder(request, { ...enabled, grant: { ...grant, limits: { ...limits, sellLimits: {} } } }));
  assert.throws(() => previewHostedOrder({ ...request, order: { ...order, orders: [] } }, enabled));
});

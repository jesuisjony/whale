import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { OrderAction } from "../src/hyperliquid.js";
import { HostedPerpSandbox } from "../src/signing-policy/hosted-perp-sandbox.js";
import { hypercoreSellKey } from "../src/signing-policy/hypercore.js";
import type { PreviewGrant } from "../src/signing-policy/hosted-perp-preview.js";

const vectors = JSON.parse(readFileSync("signer/vectors/hypercore.json", "utf8"));
const order: OrderAction = vectors.cases.find((c: { name: string }) => c.name === "a perp ioc order").job.action;
const row = order.orders[0];
const key = hypercoreSellKey(row.a);
const limits = {
  maxOrderUsd: Math.ceil(Number(row.p) * Number(row.s)),
  maxLeverage: order.orders.length,
  sellLimits: { [key]: BigInt(order.orders.length) },
};
const grant: PreviewGrant = {
  tenant: "fixture", state: "active", expiresAt: Number.MAX_SAFE_INTEGER, revision: "current", asset: row.a, limits,
};
const request = { mode: "dry_run", order, leverage: limits.maxLeverage, revision: grant.revision, id: "preview" } as const;

test("sandbox needs both flags, isolates policy and returns only a simulated receipt", () => {
  const original = process.env;
  try {
    process.env = {};
    assert.throws(() => new HostedPerpSandbox(grant), /disabled/);
    process.env.WHALE_HOSTED_PERP_SANDBOX = "true";
    assert.throws(() => new HostedPerpSandbox(grant), /disabled/);
    process.env.WHALE_HOSTED_PERP_PREVIEW = "true";
    process.env.NODE_OPTIONS = "--invalid-if-inherited";
    const sandbox = new HostedPerpSandbox(grant);
    assert.throws(() => sandbox.preview("other", request), /scope/);
    assert.deepEqual(sandbox.preview(grant.tenant, request), {
      mode: "dry_run", status: "simulated", signed: false, submitted: false,
    });
    assert.throws(() => sandbox.preview(grant.tenant, request), /replay/);
    sandbox.revoke();
    assert.throws(() => sandbox.preview(grant.tenant, { ...request, id: "next" }), /scope/);

    const preview = (patch: object, override: Partial<PreviewGrant> = {}) =>
      new HostedPerpSandbox({ ...grant, ...override }).preview(grant.tenant, { ...request, ...patch });
    assert.throws(() => preview({ mode: "submit" }), /policy/);
    assert.throws(() => preview({ revision: "old" }), /policy/);
    assert.throws(() => preview({ limits }), /policy/);
    assert.throws(() => preview({ leverage: request.leverage + 1 }), /policy/);
    assert.throws(() => preview({ order: { ...order, orders: [{ ...row, b: false }] } }), /policy/);
    assert.throws(() => preview({}, { limits: { ...limits, sellLimits: {} } }), /policy/);
    assert.throws(() => preview({}, { limits: { ...limits, maxOrderUsd: null } }), /policy/);
    assert.throws(() => preview({}, { expiresAt: Date.now() }), /policy/);
    assert.throws(() => preview({ order: { ...order, orders: [{ ...row, a: row.a + 1 }] } }), /policy/);
    assert.throws(() => preview({ order: { ...order, orders: [row, row] } }), /policy/);
    const spot: OrderAction = vectors.cases.find((c: { name: string }) => c.name === "a spot ioc order").job.action;
    const asset = spot.orders[0].a;
    assert.throws(() => preview({ order: spot }, {
      asset, limits: { ...limits, sellLimits: { [hypercoreSellKey(asset)]: limits.sellLimits[key] } },
    }), /policy/);
    assert.throws(() => preview({}, { state: "suspended" }), /scope/);
    delete process.env.WHALE_HOSTED_PERP_SANDBOX;
    assert.throws(() => sandbox.preview(grant.tenant, request), /disabled/);
  } finally {
    process.env = original;
  }
});

test("preview flags cannot enroll HyperCore or authorize a master operation", async () => {
  const original = process.env;
  try {
    process.env = { WHALE_HOSTED_PERP_SANDBOX: "true", WHALE_HOSTED_PERP_PREVIEW: "true" };
    const { HOSTED_CHAINS } = await import("../src/gateway/policy.js");
    const { CHAINS } = await import("../src/chains.js");
    const { assertTradableAction } = await import("../src/signing-policy/tradable-action.js");
    const markets = CHAINS.filter(spec => spec.chain.kind === "hypercore");
    assert.ok(markets.length);
    for (const market of markets) assert.equal(HOSTED_CHAINS.includes(market.key), false);
    assert.throws(() => assertTradableAction({ type: "approveAgent" }), /refusing/);
    const sandbox = new HostedPerpSandbox(grant);
    const master = { ...request, order: { ...order, type: "approveAgent" } } as unknown as typeof request;
    assert.throws(() => sandbox.preview(grant.tenant, master), /policy/);
    delete process.env.WHALE_HOSTED_PERP_PREVIEW;
    assert.throws(() => sandbox.preview(grant.tenant, request), /disabled/);
  } finally {
    process.env = original;
  }
});

test("sandbox accepts a sell at both limits and enforces each independently", () => {
  const original = process.env;
  try {
    process.env = { WHALE_HOSTED_PERP_SANDBOX: "true", WHALE_HOSTED_PERP_PREVIEW: "true" };
    const sell = { ...order, orders: [{ ...row, b: false, p: "4", s: "0.5" }] };
    const preview = (maxOrderUsd: number, sellUnits: bigint) =>
      new HostedPerpSandbox({
        ...grant,
        limits: { ...limits, maxOrderUsd, sellLimits: { [key]: sellUnits } },
      }).preview(grant.tenant, { ...request, order: sell });

    assert.deepEqual(preview(2, 50_000_000n), {
      mode: "dry_run", status: "simulated", signed: false, submitted: false,
    });
    assert.throws(() => preview(2, 49_999_999n), /policy/);
    assert.throws(() => preview(1, 50_000_000n), /policy/);
  } finally {
    process.env = original;
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { buildOrder } from "../src/hyperliquid.js";
import { previewHostedOrder, type PreviewGrant } from "../src/signing-policy/hosted-perp-preview.js";
import { hypercoreSellKey } from "../src/signing-policy/hypercore.js";

class Sandbox {
  #agents = new Map<string, PreviewGrant>();
  #requests = new Map<string, Set<string>>();

  approve(agent: string, grant: PreviewGrant) {
    if (this.#agents.has(agent) || grant.state !== "active") throw new Error("invalid enrollment");
    for (const current of this.#agents.values()) {
      if (current.tenant === grant.tenant && (current.state !== "revoked" || current.revision === grant.revision)) {
        throw new Error("rotation blocked");
      }
    }
    this.#agents.set(agent, structuredClone(grant));
    this.#requests.set(agent, new Set());
  }

  #lookup(agent: string, tenant: string) {
    const grant = this.#agents.get(agent);
    if (!grant || grant.tenant !== tenant) throw new Error("invalid scope");
    return grant;
  }

  revoke(agent: string, tenant: string, confirmed: boolean) {
    const grant = this.#lookup(agent, tenant);
    if (grant.state !== "revoked") grant.state = confirmed ? "revoked" : "suspended";
  }

  preview(agent: string, tenant: string, id: string, revision: string, now: number, order: ReturnType<typeof buildOrder>) {
    const grant = this.#lookup(agent, tenant);
    const seen = this.#requests.get(agent)!;
    if (seen.has(id)) throw new Error("replayed request");
    const result = previewHostedOrder({ mode: "dry_run", revision, order }, { enabled: true, tenant, grant, now });
    seen.add(id);
    return result;
  }
}

test("sandbox isolates grants, invalidates pending previews and requires confirmed revocation before rotation", () => {
  const sandbox = new Sandbox();
  const grant: PreviewGrant = {
    tenant: "alpha", revision: "one", state: "active", expiresAt: 20, asset: 4,
    limits: { maxOrderUsd: 30, maxLeverage: 2, sellLimits: { [hypercoreSellKey(4)]: 1000000n } },
  };
  const order = buildOrder({ asset: 4, isBuy: true, limitPx: 3000, size: 0.01 });
  const next = { ...grant, revision: "two" };
  sandbox.approve("a", grant);
  assert.throws(() => sandbox.approve("a", { ...grant, tenant: "beta" }));
  sandbox.approve("b", { ...grant, tenant: "beta" });
  const preview = (agent: string, tenant: string, id: string, revision = "one") =>
    sandbox.preview(agent, tenant, id, revision, 10, order);
  assert.throws(() => preview("a", "beta", "first"), /scope/);
  assert.throws(() => sandbox.revoke("a", "beta", true), /scope/);
  const receipt = preview("a", "alpha", "first");
  assert.deepEqual(receipt, { mode: "dry_run", status: "policy_checked", signed: false, submitted: false });
  assert.throws(() => preview("a", "alpha", "first"), /replayed/);
  grant.limits.maxOrderUsd = 100;
  const large = buildOrder({ asset: 4, isBuy: true, limitPx: 3100, size: 0.01 });
  assert.throws(() => sandbox.preview("a", "alpha", "large", "one", 10, large), /policy/);
  sandbox.revoke("a", "alpha", false);
  assert.throws(() => preview("a", "alpha", "queued"), /grant/);
  assert.throws(() => sandbox.approve("c", next), /rotation/);
  sandbox.revoke("a", "alpha", true);
  assert.throws(() => sandbox.approve("c", grant), /rotation/);
  sandbox.approve("c", next);
  assert.throws(() => preview("a", "alpha", "queued"), /grant/);
  assert.throws(() => preview("c", "alpha", "queued"), /grant/);
  assert.deepEqual(preview("c", "alpha", "new", "two"), receipt);
  assert.throws(() => sandbox.preview("c", "alpha", "late", "two", 20, order), /grant/);
  assert.deepEqual(preview("b", "beta", "first"), receipt);
});

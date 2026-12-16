import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { OrderAction } from "../hyperliquid.js";
import type { PreviewGrant } from "./hosted-perp-preview.js";
import { hypercoreSellKey } from "./hypercore.js";

type Request = {
  mode: "dry_run";
  id: string;
  revision: string;
  order: OrderAction;
  leverage: number;
};

function checkFlags() {
  if (process.env.WHALE_HOSTED_PERP_SANDBOX !== "true" ||
      process.env.WHALE_HOSTED_PERP_PREVIEW !== "true" ||
      (process.env.WHALE_BROADCAST ?? "false") !== "false") throw new Error("sandbox disabled");
}

export class HostedPerpSandbox {
  readonly #grant: PreviewGrant;
  readonly #seen = new Set<string>();

  constructor(grant: PreviewGrant) {
    checkFlags();
    this.#grant = structuredClone(grant);
  }

  revoke() {
    this.#grant.state = "revoked";
  }

  preview(tenant: string, request: Request) {
    checkFlags();
    const grant = this.#grant;
    if (Object.keys(request).sort().join(",") !== "id,leverage,mode,order,revision") {
      throw new Error("unexpected sandbox policy input");
    }
    if (grant.state !== "active" || !tenant || grant.tenant !== tenant ||
        !request.id?.trim() || this.#seen.has(request.id)) throw new Error("invalid sandbox scope or replay");
    const { maxOrderUsd, maxLeverage, sellLimits } = grant.limits;
    const sell = sellLimits[hypercoreSellKey(grant.asset)];
    if (typeof sell !== "bigint" || sell <= 0n) throw new Error("missing sandbox sell policy");
    const input = JSON.stringify({
      request: structuredClone(request),
      tenant, revision: grant.revision, expiresAt: grant.expiresAt, asset: grant.asset,
      maxOrderUsd, maxLeverage, sell: String(sell),
    });
    const files = ["hosted-perp-worker", "hosted-perp-preview", "hypercore", "tradable-action"]
      .map(name => fileURLToPath(new URL(`./${name}.js`, import.meta.url)));
    const child = spawnSync(process.execPath, [
      "--permission", ...files.map(path => `--allow-fs-read=${path}`), files[0],
    ], { env: {}, input, encoding: "utf8", timeout: 10000 });
    if (child.status !== 0 || child.stdout !== "policy_checked" || Date.now() >= grant.expiresAt) {
      throw new Error("sandbox policy refused");
    }
    this.#seen.add(request.id);
    return { mode: "dry_run", status: "simulated", signed: false, submitted: false } as const;
  }
}

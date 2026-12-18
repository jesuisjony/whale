import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Fastify from "fastify";
import pg from "pg";
import { registerWalletRoutes } from "../src/gateway/routes-wallets.js";
import { DEFAULT_POLICY } from "../src/gateway/policy.js";
import { chainByEvmId, chainByKey, L1_DATA_FEE_CHAIN_IDS } from "../src/chains.js";
import { loadConfig } from "../src/config.js";

test("a retired network stays readable without being advertised or enabled", () => {
  const old = chainByKey("blast");
  assert.ok(old && old.chain.kind === "evm");
  assert.equal(chainByEvmId(old.chain.chainId)?.key, "blast");
  assert.equal(loadConfig({ ENABLED_CHAINS: "blast" }).enabledChainKeys.has("blast"), false);
  const html = readFileSync("site/index.html", "utf8");
  assert.doesNotMatch(html, /blast/i);
});

test("the site separates the gateway inventory from default and limited networks", async (t) => {
  const app = Fastify();
  const pool = new pg.Pool();
  t.after(async () => {
    await app.close();
    await pool.end();
  });
  registerWalletRoutes(app, pool, false);
  const response = await app.inject({ method: "GET", url: "/api/meta" });
  assert.equal(response.statusCode, 200);
  const { hostedChains } = response.json<{ hostedChains: string[] }>();
  const labels: Record<string, string> = { bnb: "BNB Chain", hyperevm: "HyperEVM" };
  const names = hostedChains.map(key => labels[key] ?? key[0].toUpperCase() + key.slice(1)).sort((a, b) => a.localeCompare(b, "en"));
  assert.deepEqual(DEFAULT_POLICY.chains, hostedChains);
  assert.ok(!hostedChains.includes("blast"));
  const reviews = hostedChains.filter(key => {
    const chain = chainByKey(key)?.chain;
    return chain?.kind === "evm" && L1_DATA_FEE_CHAIN_IDS.has(chain.chainId);
  });
  assert.deepEqual(reviews.sort(), ["base", "optimism", "scroll"]);
  const local = loadConfig({});
  assert.deepEqual(hostedChains.filter(key => !local.enabledChainKeys.has(key)).sort(), ["ethereum", "monad"]);
  assert.equal(local.supportByChain.monad, "disabled");
  assert.equal(local.supportByChain.zksync, "dry_run");
  for (const page of ["site/index.html", "site/docs/index.html"]) {
    const html = readFileSync(page, "utf8");
    if (page === "site/index.html") {
      for (const [scope, expected] of [["hosted", names], ["local", ["zkSync", "Bitcoin", "HyperCore"]]] as const) {
        const list = html.split(`data-networks="${scope}">`)[1].split("</ul>")[0];
        const rows = [...list.matchAll(/<li>(.*?)<\/li>/g)].map(match => match[1]);
        assert.deepEqual(rows.map(row => row.replace(/<[^>]*>/g, "")), expected);
        for (const row of rows) {
          if (row.endsWith("Bitcoin")) {
            assert.ok(row.includes("/assets/icons.svg#currency-btc"));
            assert.ok(readFileSync("site/assets/icons.svg", "utf8").includes('id="currency-btc"'));
          } else {
            const path = row.match(/<img src="(\/assets\/logos\/c-[a-z-]+\.(?:png|webp))" alt=""/)?.[1];
            assert.ok(path && readFileSync("site" + path).length, row);
          }
        }
      }
    } else {
      assert.deepEqual([...html.matchAll(/<span data-networks="hosted">([^<]+)<\/span>/g)].map(m => m[1]), [names.join(", ")], page);
    }
    assert.ok(html.includes(`${names.length} networks`), page);
    assert.doesNotMatch(html, /15 networks/i);
    const copy = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    assert.match(copy, /New hosted wallets include every supported network by default\./);
    assert.match(copy, /Existing wallets keep their settings/);
    assert.match(copy, /Base, Optimism and Scroll/);
    assert.match(copy, /Local only[^<]*?zkSync.*?HyperCore/);
    assert.match(html, /Ethereum[^.]*opt.in/i);
    assert.match(html, /Monad[^.]*(?:disabled|off)/i);
    assert.match(html, /zkSync[^.]*(?:preview|simulation|dry.run)/i);
  }
});

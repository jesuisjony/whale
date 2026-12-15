import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { chainByEvmId, chainByKey } from "../src/chains.js";
import { loadConfig } from "../src/config.js";

test("a retired network stays readable without being advertised or enabled", () => {
  const old = chainByKey("blast");
  assert.ok(old && old.chain.kind === "evm");
  assert.equal(chainByEvmId(old.chain.chainId)?.key, "blast");
  assert.equal(loadConfig({ ENABLED_CHAINS: "blast" }).enabledChainKeys.has("blast"), false);
  const html = readFileSync("site/index.html", "utf8");
  assert.doesNotMatch(html, /blast/i);
  const count = html.match(/<span class="chip(?: off)?">/g)?.length;
  assert.ok(count && html.includes(`${count} networks`));
});

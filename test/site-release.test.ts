import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { DEFAULT_POLICY } from "../src/gateway/policy.js";
import { hostedModes, HOSTED_TOOLS } from "../src/gateway/mcp-tool-schemas.js";
import { TOOLS } from "../src/mcp-server.js";

const root = new URL("../../", import.meta.url);
const links = [
  ["icon", "favicon.ico"],
  ["icon", "favicon.svg"],
  ["apple-touch-icon", "apple-touch-icon.png"],
  ["manifest", "site.webmanifest"],
];

for (const page of ["site/index.html", "site/docs/index.html"]) {
  const html = readFileSync(new URL(page, root), "utf8");

  test(`${page} keeps the complete tool inventories in the reference only`, () => {
    for (const [scope, tools] of Object.entries({ local: TOOLS, hosted: HOSTED_TOOLS })) {
      const inventory = new RegExp(`<span data-tools="${scope}">([^<]*)</span>`, "g");
      const shown = Array.from(html.matchAll(inventory), (match) => match[1]);
      const names = tools.map((tool) => tool.name).sort();
      if (page === "site/docs/index.html") {
        assert.deepEqual(shown, [names.join(", ")], scope);
      } else {
        assert.deepEqual(shown, []);
        for (const name of names.filter(name => name.includes("_"))) assert.ok(!html.includes(name), name);
      }
    }
  });

  test(`${page} distinguishes local and hosted limits and the default approval mode`, () => {
    const local = loadConfig({});
    assert.deepEqual([local.maxUsdPerTrade, local.dailyUsdCap], [null, null]);
    assert.ok(DEFAULT_POLICY.maxTxUsd > 0 && DEFAULT_POLICY.dailyUsd >= DEFAULT_POLICY.maxTxUsd);
    assert.match(HOSTED_TOOLS.find(tool => tool.name === "set_limits")!.description, /can only lower or keep/i);
    const copy = html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
    assert.match(copy, /Local limits are optional and off until you set them\./);
    assert.match(copy, /Hosted wallets start with per-request and daily limits\./);
    assert.match(copy, /(?:Your agent|set_limits tool) can only lower/);
    assert.equal(DEFAULT_POLICY.approvalAboveUsd, null);
    assert.deepEqual(hostedModes, { swap: ["dry_run", "paper"], transfer: ["dry_run"], bridge: ["dry_run"], binance_perp: ["dry_run", "paper"] });
    if (page === "site/index.html") {
      assert.match(copy, /Beta: hosted transactions are preview-only — no funds move/);
      assert.match(copy, /Manual Approve every request with your passkey/);
      assert.match(copy, /Partial Auto up to the amount you choose\. Passkey above it/);
      assert.match(copy, /Full Default Auto within your spending limits/);
      assert.match(copy, /Your agent can only lower them, never raise them/);
      assert.match(copy, /External sends always need your passkey/);
    } else {
      assert.match(copy, /Full is the default\./);
      assert.match(copy, /All three modes are preview-only during beta/);
      assert.match(copy, /Manual[^.]*every/i);
      assert.match(copy, /Partial[^.]*[.]?[^.]*above the amount you choose/i);
      assert.match(copy, /Full[^.]*(?:without asking|does not ask)/);
      assert.match(copy, /external recipient always requires your passkey/);
    }
    if (page === "site/docs/index.html") assert.match(copy, /x402_quote reads payment options and pays nothing/);
    assert.match(html, /<meta name="description" content="[^"]*preview/i);
  });

  test(`${page} links to the release icons and manifest`, () => {
    for (const [rel, file] of links) {
      assert.ok(html.includes(`<link rel="${rel}" href="/${file}"`), file);
    }
  });
}

test("site icons and manifest match the brand originals", () => {
  const manifest = JSON.parse(readFileSync(new URL("assets/brand/site.webmanifest", root), "utf8"));
  const paths = links.map(([, file]) => file);
  for (const icon of manifest.icons) paths.push(icon.src.slice(1));
  for (const path of paths) {
    const original = readFileSync(new URL(`assets/brand/${path}`, root));
    assert.ok(original.equals(readFileSync(new URL(`site/${path}`, root))), path);
  }
});

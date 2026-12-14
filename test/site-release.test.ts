import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { HOSTED_TOOLS } from "../src/gateway/mcp-tool-schemas.js";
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

  test(`${page} lists the shipped local and hosted MCP tools`, () => {
    for (const [scope, tools] of Object.entries({ local: TOOLS, hosted: HOSTED_TOOLS })) {
      const inventory = new RegExp(`<span data-tools="${scope}">([^<]*)</span>`, "g");
      const shown = Array.from(html.matchAll(inventory), (match) => match[1]);
      assert.deepEqual(shown, [tools.map((tool) => tool.name).sort().join(", ")], scope);
    }
  });

  test(`${page} links each comparison row to a documented PayBox task`, () => {
    const guide = readFileSync(new URL("bench/README.md", root), "utf8");
    const section = guide.split("## PayBox comparison")[1].split("\n## ")[0];
    const tasks = Array.from(section.split("| --- | --- |")[1].matchAll(/^\| ([^|]+) \| /gm), (match) => match[1]);
    assert.ok(tasks.length > 0);
    const url = "https://github.com/jesuisjony/whale/blob/main/bench/README.md#paybox-comparison";
    const rows = html.match(/<th scope="row" class="sticky">.*?<\/th>/g);
    assert.deepEqual(rows, tasks.map((task) => `<th scope="row" class="sticky"><a href="${url}">${task}</a></th>`));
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

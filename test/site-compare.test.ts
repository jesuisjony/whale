import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

function read(relative: string): string {
  return readFileSync(new URL(`../../${relative}`, import.meta.url), "utf8");
}

function text(html: string): string {
  const outsideTags = html.split("<").map((part) => part.slice(part.indexOf(">") + 1));
  return outsideTags.join("").replace(/\s+/g, " ").trim();
}

test("both pages show the same accessible four-wallet comparison without unrun results", () => {
  const expected = [
    ["Whale", "Local or hosted MCP", "Hosted limits start in place. Your agent can only lower them. Local limits are optional."],
    ["MetaMask", "Agent Wallet CLI and skills", "Choose an approval mode and set daily limits."],
    ["Phantom", "Phantom MCP server", "Check your wallet for available spending limits."],
    ["PayBox", "Plugin and hosted MCP", "Choose which actions to allow and when to require approval."],
  ];
  for (const page of ["site/index.html", "site/docs/index.html"]) {
    const html = read(page);
    const tables = [...html.matchAll(/<table class="wallet-options">([\s\S]*?)<\/table>/g)];
    assert.equal(tables.length, 1, page);
    const table = tables[0][1];
    assert.match(table, /<caption[^>]*>[^<]+<\/caption>/);
    assert.equal(table.match(/<th scope="col">/g)?.length, 3);
    const rows = [...table.matchAll(/<tr>\s*<th scope="row">([^<]+)<\/th>\s*<td>([^<]+)<\/td>\s*<td>([^<]+)<\/td>\s*<\/tr>/g)];
    assert.deepEqual(rows.map(row => row.slice(1)), expected, page);
    assert.doesNotMatch(html, /cell-short|paybox-comparison|Archived feature comparison|class="compare"|\bUnrun\b|>Not run</i);
  }
});

test("site pages carry no inline script or style, so the CSP in _headers holds", () => {
  assert.match(read("site/_headers"), /script-src 'self'; style-src 'self';/);
  const pages = ["site/index.html", ...readdirSync(new URL("../../site/docs/", import.meta.url))
    .filter((f) => f.endsWith(".html")).map((f) => `site/docs/${f}`)];
  for (const page of pages) {
    const html = read(page);
    assert.doesNotMatch(html, /<style|\sstyle=|\son[a-z]+=/i, page);
    for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) assert.match(tag, /\ssrc="\/[^"]+"/,`${page}: ${tag}`);
  }
});

test("public issue status links to open reports and evidence on both pages", () => {
  for (const page of ["site/index.html", "site/docs/index.html"]) {
    const html = read(page);
    assert.ok(html.includes("whale/issues?q=is%3Aissue+is%3Aopen"));
    assert.ok(html.includes("whale/blob/main/docs/issue-coverage.md"));
    assert.doesNotMatch(text(html), /no (known )?issues (reported|found)/i);
  }
  for (const link of read("docs/issue-coverage.md").matchAll(/\]\(\.\.\/(test\/[\w.-]+)\)/g)) assert.ok(read(link[1]));
});

test("both pages disclose unresolved execution risks alongside comparison evidence", () => {
  for (const page of ["site/index.html", "site/docs/index.html"]) {
    const html = read(page);
    for (const issue of [80, 187, 191]) assert.ok(html.includes(`whale/issues/${issue}"`));
    assert.match(text(html), /Hosted perps are unavailable/);
    assert.doesNotMatch(text(html), /self-hosted live/i);
  }
});

test("both pages give icon-only GitHub links accessible names", () => {
  for (const page of ["site/index.html", "site/docs/index.html"]) {
    const html = read(page);
    const icons = [...html.matchAll(/<a class="pill [^"]*github-icon"[^>]*>([\s\S]*?)<\/a>/g)];
    assert.equal(icons.length, page === "site/index.html" ? 2 : 1);
    for (const [link, body] of icons) {
      assert.match(link, /aria-label="Whale on GitHub"/);
      assert.match(body, /#github-logo/);
      assert.equal(text(body), "");
    }
    assert.doesNotMatch(html, /two open risks|revision 206b9ba/);
  }
});

test("all approval modes show their explanation and the external recipient exception", () => {
  const html = read("site/index.html");
  for (const name of ["Manual", "Partial", "Full"]) assert.ok(html.includes(`<article><h3>${name}</h3><p>`));
  assert.match(html, /external recipient always requires your passkey/);
});

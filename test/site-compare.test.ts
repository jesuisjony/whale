import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

type Cell = { long: string; short: string | null };
type Row = { label: Cell; cells: Cell[] };
type PenNode = { id?: string; type?: string; content?: string; children?: PenNode[] };

const MOBILE_TABLE = "WNzq4";

// Where the pen's mobile label contradicts its own full text, the site follows the full text.
const FULL_TEXT_WINS = [
  { row: "Spend caps server-side", pen: "?", site: "Reported", why: "Phantom reports limits" },
  { row: "Networks", pen: "EVM+SOL +HL+BTC", site: "EVM+SOL +HL", why: "MetaMask lists no Bitcoin" },
  { row: "Networks", pen: "SOL+EVM+4", site: "SOL+EVM+3", why: "Phantom lists Bitcoin, Sui and HL besides SOL and EVM" },
];

function read(relative: string): string {
  return readFileSync(new URL(`../../${relative}`, import.meta.url), "utf8");
}

function text(html: string): string {
  const outsideTags = html.split("<").map((part) => part.slice(part.indexOf(">") + 1));
  return outsideTags.join("").replace(/\s+/g, " ").trim();
}

function span(html: string, cls: string): string | null {
  const match = html.match(new RegExp(`<span class="${cls}"[^>]*>([\\s\\S]*?)</span>`));
  return match ? text(match[1]) : null;
}

function cell(html: string): Cell {
  const body = html.replace(/<small>[\s\S]*?<\/small>/, "");
  return { long: span(body, "cell-long") ?? text(body), short: span(body, "cell-short") };
}

function compareRows(relative: string): Row[] {
  const tbody = read(relative).match(/<table class="compare"[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/);
  assert.ok(tbody, `${relative} has a comparison table`);
  return [...tbody[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(([, tr]) => {
    const [label, ...cells] = [...tr.matchAll(/<(th|td)[^>]*>([\s\S]*?)<\/\1>/g)].map((m) => m[2]);
    return { label: cell(label), cells: cells.filter((c) => !c.includes('class="yes"')).map(cell) };
  });
}

function mobile(c: Cell): string {
  return c.short ?? c.long;
}

function penMobileRows(): string[][] {
  const pen = JSON.parse(read("design/whale.pen")) as PenNode;
  const find = (node: PenNode): PenNode | undefined =>
    node.id === MOBILE_TABLE ? node : node.children?.map(find).find(Boolean);
  const texts = (node: PenNode): string[] =>
    node.type === "text" ? [String(node.content).replace(/\s+/g, " ").trim()] : (node.children ?? []).flatMap(texts);
  const table = find(pen);
  assert.ok(table, "the pen has the mobile comparison table");
  return (table.children ?? []).map(texts).filter((row) => row.length > 0).slice(1);
}

test("the landing and docs comparison tables show the same cells", () => {
  assert.deepEqual(compareRows("site/docs/index.html"), compareRows("site/index.html"));
});

test("every short label is hidden from screen readers next to its full text", () => {
  for (const page of ["site/index.html", "site/docs/index.html"]) {
    const html = read(page);
    const shorts = html.match(/class="cell-short"/g)?.length ?? 0;
    const paired = html.match(/<span class="cell-long">[^<]+<\/span><span class="cell-short" aria-hidden="true">/g)?.length ?? 0;
    assert.ok(shorts > 0, `${page} has short labels`);
    assert.equal(paired, shorts, page);
  }
});

test("on a phone the table shows the pen's short labels unless they contradict the full text", () => {
  const expected = penMobileRows().map(([label, ...cells]) => [
    label,
    ...cells.map((pen) => FULL_TEXT_WINS.find((w) => w.row === label && w.pen === pen)?.site ?? pen),
  ]);
  const shown = compareRows("site/index.html").map((row) => [mobile(row.label), ...row.cells.map(mobile)]);
  assert.deepEqual(shown, expected);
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

test("both pages show four wallets before optional technical details and name icon-only GitHub buttons", () => {
  for (const page of ["site/index.html", "site/docs/index.html"]) {
    const html = read(page);
    const table = html.match(/<table class="wallet-options">([\s\S]+?)<\/table>/)?.[1] ?? "";
    assert.deepEqual([...table.matchAll(/<th scope="row">([^<]+)<\/th>/g)].map(m => m[1]),
      ["Whale", "MetaMask", "Phantom", "PayBox"]);
    assert.ok(html.indexOf(table) < html.indexOf('<details class="wallet-info">'));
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

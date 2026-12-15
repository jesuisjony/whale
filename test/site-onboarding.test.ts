import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const site = new URL("../../site/", import.meta.url);
const html = readFileSync(new URL("index.html", site), "utf8");
const docs = readFileSync(new URL("docs/index.html", site), "utf8");

test("each hosted setup link has a matching guide and copy target", () => {
  for (const host of ["grok", "dots", "duet", "muse", "hermes", "gemini", "claude", "codex", "mcp"]) {
    assert.ok(docs.includes(`href="/#setup-${host}"`));
    const button = html.split(`href="#setup-${host}"`)[1].split("</a>")[0];
    if (host !== "mcp") {
      const logo = button.match(/src="\/assets\/logos\/([^"]+)"/)?.[1];
      assert.ok(logo && readFileSync(new URL("assets/logos/" + logo, site)).length);
    }
    const guide = html.split(`id="setup-${host}"`)[1].split("</article>")[0];
    assert.ok(guide.includes(`data-copy-from="copy-${host}"`));
    const snippet = guide.split(`id="copy-${host}">`)[1].split("</pre>")[0];
    assert.ok(snippet.includes("https://app.mywhalewallet.com/mcp"));
    assert.doesNotMatch(snippet, /Bearer|WHALE_BROADCAST|api_key/i);
  }
  assert.match(html, /id="first-request">[^<]*wallet_status/);
});

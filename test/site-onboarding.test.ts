import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const site = new URL("../../site/", import.meta.url);
const html = readFileSync(new URL("index.html", site), "utf8");
const docs = readFileSync(new URL("docs/index.html", site), "utf8");

test("each hosted setup link has a matching guide and copy target", () => {
  for (const host of ["grok", "claude", "codex", "mcp", "claude-web", "gemini", "hermes", "dot"]) {
    assert.ok(docs.includes(`href="/#setup-${host}"`));
    const guide = html.split(`id="setup-${host}"`)[1].split("</article>")[0];
    assert.equal(guide, docs.split(`id="setup-${host}"`)[1].split("</article>")[0]);
    const logo = guide.match(/src="\/assets\/logos\/([^"]+)"/)?.[1];
    assert.ok(logo && readFileSync(new URL("assets/logos/" + logo, site)).length);
    assert.ok(guide.includes(`data-copy-from="copy-${host}"`));
    const snippet = guide.split(`id="copy-${host}">`)[1].split("</pre>")[0];
    assert.ok(snippet.includes("https://app.mywhalewallet.com/mcp"));
    assert.doesNotMatch(snippet, /Bearer|WHALE_BROADCAST|api_key/i);
  }
  assert.match(html, /id="first-request">[^<]*status[^<]*do not sign or send/i);
});

test("the site and docs take returning users straight to the dashboard", () => {
  for (const page of [html, docs]) {
    const header = page.split("</header>")[0];
    assert.match(header, /href="https:\/\/app\.mywhalewallet\.com\/wallets">Sign in<\/a>/);
    assert.match(header, /href="https:\/\/github\.com\/jesuisjony\/whale"/);
  }
});

test("one visible setup path gives direct instructions without toggles", () => {
  assert.doesNotMatch(html, /<details|<summary|data-host=|aria-expanded|aria-pressed|role="(?:tab|switch)|toggle|accordion|availability varies|unverified/i);
  assert.match(html, /Create a wallet[\s\S]*Connect your agent[\s\S]*Test it/i);
  assert.match(html, /claude mcp add --transport http whale https:\/\/app\.mywhalewallet\.com\/mcp/);
  assert.match(html, /codex mcp add whale --url https:\/\/app\.mywhalewallet\.com\/mcp\s+codex mcp login whale/);
  for (const name of ["Grok Bot", "Claude Code", "ChatGPT", "Codex"]) assert.ok(html.includes(name));
  for (const [, id] of docs.matchAll(/href="\/#([^"]+)"/g)) assert.ok(html.includes(`id="${id}"`), id);
});

test("onboarding explains provider access, key safety, recovery and license terms", () => {
  assert.ok(html.includes('href="/docs/#account-safety"'));
  assert.ok(docs.includes('id="account-safety"'));
  for (const page of [html, docs]) {
    assert.match(page, /Never [^.]*private key[^.]*chat/i);
    assert.match(page, /tool results[^.]*balances/i);
    assert.match(page, /backup passkey/i);
    assert.match(page, /href="https:\/\/github\.com\/jesuisjony\/whale\/blob\/main\/LICENSE">MIT License/);
  }
});

test("hosted setup keeps the supported client commands separate from the local plugin", () => {
  for (const page of [html, docs]) {
    assert.doesNotMatch(page, /<details|<summary/i);
    assert.match(page, /gemini mcp add --transport http whale https:\/\/app\.mywhalewallet\.com\/mcp/);
    assert.ok(page.includes("/mcp auth whale"));
    assert.ok(page.includes("Dot profile → Customize → Plugins → Whale"));
    assert.ok(page.includes("mcp_servers:\n  whale:\n    url: https://app.mywhalewallet.com/mcp\n    auth: oauth"));
    assert.ok(page.includes("hermes mcp login whale"));
    for (const [, target] of page.matchAll(/data-copy-from="([^"]+)"/g)) {
      assert.equal(page.split(`id="${target}"`).length, 2, target);
    }
  }
  assert.ok(docs.includes("hermes plugins install jesuisjony/whale --no-enable\nhermes plugins enable whale\nhermes"));
  assert.ok(html.includes('aria-label="Choose your agent"'));
});

test("the examples and comparison offer accessible choices and live answers", () => {
  for (const [name, expected] of [["example", ["routine", "above", "external"]], ["focus-question", ["connect", "control"]]] as const) {
    const group = html.split(`<fieldset class="choices" id="${name}" hidden>`)[1].split("</fieldset>")[0];
    assert.match(group, /<legend>[^<]+<\/legend>/);
    const options = [...group.matchAll(/<label><input type="radio" name="([^"]+)" value="([^"]+)"( checked)?><span>[^<]+<\/span><\/label>/g)];
    assert.deepEqual(options.map(m => [m[1], m[2], Boolean(m[3])]), expected.map((v, i) => [name, v, i === 0]));
  }
  assert.ok(html.includes('class="mode-options" aria-live="polite" aria-atomic="true"'));
  assert.ok(html.includes('<output class="answer" aria-live="polite"'));
});

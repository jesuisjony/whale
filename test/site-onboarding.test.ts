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

test("the site and docs take returning users straight to the dashboard", () => {
  for (const page of [html, docs]) {
    const header = page.split("</header>")[0];
    assert.match(header, /href="https:\/\/app\.mywhalewallet\.com\/wallets">Sign in<\/a>/);
    assert.match(header, /href="https:\/\/github\.com\/jesuisjony\/whale"/);
  }
});

test("hosted guides identify the same provider as the setup picker", () => {
  for (const [host, name] of Object.entries({ grok: "Grok Bot", dots: "Dots", duet: "Claude Duet", gemini: "Gemini" })) {
    const picker = html.split(`href="#setup-${host}"`)[1].split("</a>")[0];
    const heading = html.split(`id="setup-${host}"`)[1].split("</h3>")[0];
    const logo = picker.match(/src="[^"]+"/)?.[0];
    assert.ok(logo && heading.includes(logo), name);
    assert.ok(picker.includes(name) && heading.includes(name), name);
  }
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

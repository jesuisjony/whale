import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const site = new URL("../../site/", import.meta.url);
const html = readFileSync(new URL("index.html", site), "utf8");
const docs = readFileSync(new URL("docs/index.html", site), "utf8");

test("each hosted setup link has a matching guide and copy target", () => {
  for (const host of ["grok", "claude", "codex", "mcp", "claude-web", "gemini", "hermes", "dot", "cursor"]) {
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

test("all three example buttons update the passkey badges without switching comparison columns", () => {
  const group = html.split('<fieldset class="choices" id="example" hidden>')[1].split("</fieldset>")[0];
  assert.match(group, /<legend>[^<]+<\/legend>/);
  const options = [...group.matchAll(/<label><input type="radio" name="example" value="([^"]+)"( checked)?><span>([^<]+)<\/span><\/label>/g)];
  assert.deepEqual(options.map(m => [m[1], Boolean(m[2]), m[3]]), [
    ["routine", true, "Small swap"], ["above", false, "Large swap"], ["external", false, "Send to someone else"],
  ]);
  assert.ok(html.includes('class="mode-options" aria-live="polite" aria-atomic="true"'));
  const cards = [...html.matchAll(/<article data-mode="([^"]+)">[^]*?<strong hidden><\/strong>/g)].map(([, mode]) => {
    const badge = { hidden: true, textContent: "" };
    return { dataset: { mode }, badge, querySelector: (selector: string) => selector === "strong" ? badge : null };
  });
  assert.deepEqual(cards.map(card => card.dataset.mode), ["manual", "partial", "full"]);
  let value = "routine";
  let change: () => void = () => assert.fail("missing change handler");
  const examples = {
    hidden: true,
    querySelector: (selector: string) => selector === "input:checked" ? { value } : null,
    addEventListener(event: string, listener: () => void) {
      assert.equal(event, "change");
      change = listener;
    },
  };
  const document = {
    querySelector: () => null,
    querySelectorAll: (selector: string) => selector === ".mode-options article" ? cards : [],
    getElementById: (id: string) => id === "example" ? examples : null,
  };
  runInNewContext(readFileSync(new URL("site.js", site), "utf8"), { document, navigator: {} });
  assert.equal(examples.hidden, false);
  const statuses = () => cards.filter(card => !card.badge.hidden).map(card => card.badge.textContent);
  const ask = "Passkey required";
  assert.deepEqual(statuses(), [ask, "Auto", "Auto"]);
  value = "above";
  change();
  assert.deepEqual(statuses(), [ask, ask, "Auto"]);
  value = "external";
  change();
  assert.deepEqual(statuses(), [ask, ask, ask]);
  assert.doesNotMatch(html, /focus-question|data-focus/);
});

test("local setup comes first and matches both client launchers", () => {
  for (const page of [html, docs]) {
    const start = page.indexOf('id="local-install"');
    assert.ok(start > 0 && start < page.indexOf('id="cloud"'));
    assert.ok(page.includes("node scripts/setup-local.mjs"));
    assert.ok(page.includes('codex mcp add whale -- node "$PWD/scripts/mcp-server.mjs"'));
    assert.ok(page.includes('claude mcp add --scope user whale -- node "$PWD/scripts/mcp-server.mjs"'));
    for (const id of ["local-install", "local-codex", "local-claude", "local-prompt"]) {
      assert.equal(page.split('id="' + id + '"').length, 2);
      assert.ok(page.includes('data-copy-from="' + id + '"'));
    }
  }
});

test("the agent picker separates terminal setup, plugin and account guides", () => {
  for (const page of [html, docs]) {
    const options = [...page.matchAll(/name="client" value="([^"]+)"/g)].map(match => match[1]);
    assert.deepEqual(options, ["codex", "claude", "cursor", "muse", "gemini", "hermes", "grok", "dots", "duet", "manual"]);
    for (const key of ["hermes", "grok", "dots", "duet"]) assert.ok(page.includes(`id="agent-${key}"`));
    assert.ok(page.includes('id="local-hermes-command">hermes plugins install jesuisjony/whale --no-enable</pre>'));
    assert.ok(page.includes('id="local-hermes-enable">hermes plugins enable whale'));
  }
});

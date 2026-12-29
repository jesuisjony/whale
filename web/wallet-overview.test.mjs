import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";

test("WalletOverview reports only readable balances and retries failed reads", async t => {
  const server = await createServer({
    root: fileURLToPath(new URL(".", import.meta.url)),
    configFile: false,
    server: { port: 0 },
  });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const html = await server.transformIndexHtml("/overview.html", `
    <div id="root"></div>
    <script type="module">
      import { createElement } from "react";
      import { createRoot } from "react-dom/client";
      import { WalletOverview } from "/src/components/WalletOverview.tsx";
      const wallet = { id: "example", addresses: [{ family: "evm", address: "example" }] };
      createRoot(document.getElementById("root")).render(createElement(WalletOverview, { wallet }));
    </script>`);
  await page.route("**/overview.html", route => route.fulfill({ contentType: "text/html", body: html }));
  const zero = { chain: "base", holdings: [{ symbol: "ETH", amount: 0 }] };
  const failed = { chain: "hyperevm", holdings: null };
  const funded = { chain: "base", holdings: [{ symbol: "USDC", amount: 7 }] };
  let response;
  await page.route("**/api/wallets/example/balance", route => route.fulfill(response));
  const retry = page.getByRole("button", { name: "Retry" });
  for (const [name, networks, expected] of [
    ["zero", [zero], "Balance: 0"],
    ["partial zero", [zero, failed], "Balance: 0"],
    ["partial positive", [funded, failed], "1 asset"],
    ["all failed", [failed], "Balances unavailable."],
    ["endpoint failed", null, "Balances unavailable."],
  ]) {
    await t.test(name, async () => {
      response = networks ? { json: { networks } } : { status: 503 };
      await page.goto(server.resolvedUrls.local[0] + "overview.html");
      await page.getByRole("heading", { name: "Assets" }).waitFor();
      await page.getByText("Loading balances…").waitFor({ state: "hidden" });
      const text = await page.locator("body").innerText();
      assert.ok(text.includes(expected), text);
      if (networks?.includes(funded)) assert.match(text, /USDC\s+7/);
      if (networks?.length === 2) assert.match(text, /Balances unavailable for hyperevm/);
      if (expected === "Balances unavailable.") assert.doesNotMatch(text, /Balance: 0/);
      if (name === "zero") return assert.equal(await retry.count(), 0);
      response = { json: { networks: [zero] } };
      await retry.click();
      await retry.waitFor({ state: "hidden" });
      await page.getByText("Balance: 0").waitFor();
      assert.doesNotMatch(await page.locator("body").innerText(), /unavailable/);
    });
  }
});

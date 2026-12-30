import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const policy = { chains: ["base"], actions: ["swap"], maxTxUsd: 10, dailyUsd: 20, approvalAboveUsd: null };
const wallet = { id: "example", status: "active", label: "Example", policy };

async function openPopup(page, url) {
  const popup = page.waitForEvent("popup");
  await page.evaluate(url => { window.open(url, "_blank", "popup"); }, url);
  return popup;
}

test("Agent connections", async t => {
  const server = await createServer({
    root: fileURLToPath(new URL(".", import.meta.url)),
    configFile: false,
    server: { port: 0 },
  });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const base = server.resolvedUrls.local[0];
  const html = await server.transformIndexHtml("/test.html", `
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <div id="root"></div>
    <script type="module">
      import "/src/styles.css";
      import "/src/experience.css";
      import { createElement } from "react";
      import { createRoot } from "react-dom/client";
      import { Connect } from "/src/pages/Connect.tsx";
      import { Device } from "/src/pages/Device.tsx";
      import { Agents } from "/src/pages/Agents.tsx";
      const views = {
        "#connect": createElement(Connect, { requestId: "request" }),
        "#device": createElement(Device, { initialCode: "test" }),
        "#agents": createElement(Agents, { wallet: ${JSON.stringify(wallet)}, onChange() {} }),
      };
      createRoot(document.getElementById("root")).render(views[location.hash]);
    </script>`);
  for (const width of [1280, 390]) {
    await t.test(String(width), async t => {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      t.after(() => context.close());
      context.setDefaultTimeout(5000);
      const callback = "https://client.example/callback";
      let revision = 0;
      let fail = false;
      await context.route("**/test.html", route => route.fulfill({ contentType: "text/html", body: html }));
      await context.route(base + "wallets", route => route.fulfill({ contentType: "text/html", body: "Dashboard" }));
      await context.route(callback + "**", route => route.fulfill({ contentType: "text/html", body: "Returned" }));
      await context.route("**/oauth/requests/request", route => route.fulfill({ json: { client: { name: "Example", redirectHost: "client.example" } } }));
      await context.route("**/api/**", route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/approve") && fail) return route.fulfill({ status: 403, json: { error: "failed" } });
        const replies = {
          "/api/me": {},
          "/api/wallets": { wallets: [wallet] },
          "/api/device/test": { client: "Device", deviceName: "Laptop" },
          "/api/device/test/approve": {},
          "/api/oauth/requests/request/approve": { redirect: callback + "?code=fixture&state=test" },
          "/api/oauth/requests/request/deny": { redirect: callback + "?error=access_denied" },
        };
        if (path.endsWith("/agents")) {
          return route.fulfill({ json: { agents: [{ id: "one", name: "Agent " + ++revision, limits: policy, keyPrefixes: [], signInMethod: "oauth" }] } });
        }
        return route.fulfill({ json: replies[path] });
      });
      const dashboard = await context.newPage();
      await dashboard.clock.install();
      await dashboard.goto(base + "test.html#agents");
      const refreshed = async trigger => {
        const before = revision;
        await trigger();
        await dashboard.getByText("Agent " + (before + 1), { exact: true }).waitFor();
      };
      await dashboard.getByText("Agent 1", { exact: true }).waitFor();
      await t.test("refresh keeps edits", async () => {
        await dashboard.getByText("Edit limits").click();
        const draft = dashboard.locator("tbody input[type=number]").first();
        await draft.fill("7");
        await refreshed(() => dashboard.evaluate(() => window.dispatchEvent(new Event("focus"))));
        await refreshed(() => dashboard.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))));
        await dashboard.getByText("Connect an agent", { exact: true }).click();
        await dashboard.waitForTimeout(100);
        await refreshed(() => dashboard.clock.fastForward(11000));
        assert.equal(await draft.inputValue(), "7");
        await dashboard.getByText("Connect an agent", { exact: true }).click();
        await dashboard.waitForTimeout(100);
        const before = revision;
        await dashboard.clock.fastForward(22000);
        assert.equal(revision, before);
      });
      const page = await context.newPage();
      const click = name => page.getByRole("button", { name, exact: true }).click();
      const success = page.getByRole("heading", { name: "Agent connected" });
      await t.test("denial and failed approval", async () => {
        await page.goto(base + "test.html#connect");
        await click("Deny");
        await page.waitForURL(callback + "?error=access_denied");
        await page.goto(base + "test.html#connect");
        await click("Continue");
        fail = true;
        await click("Allow");
        await page.getByText("failed", { exact: true }).waitFor();
        assert.equal(await success.count(), 0);
        fail = false;
      });
      for (const mode of ["same tab", "popup"]) {
        await t.test("approval confirms and returns to client in " + mode, async () => {
          const url = base + "test.html#connect";
          const client = mode === "popup" ? await openPopup(page, url) : page;
          if (mode === "same tab") {
            await client.goto("about:blank");
            await client.goto(url);
          }
          await client.getByRole("button", { name: "Continue" }).click();
          await client.getByText("Customize permissions").click();
          await client.getByLabel("Agent name").fill("Research");
          await refreshed(() => client.getByRole("button", { name: "Allow" }).click());
          await client.getByRole("heading", { name: "Agent connected" }).waitFor();
          await client.getByText("Research", { exact: true }).waitFor();
          assert.equal(await client.getByRole("link", { name: /dashboard/i }).getAttribute("href"), "/wallets");
          const destination = client.waitForEvent("popup");
          await client.getByRole("link", { name: /dashboard/i }).click();
          const opened = await destination;
          await opened.waitForURL(base + "wallets");
          await client.waitForURL(callback + "?code=fixture&state=test");
          await opened.close();
        });
      }
      await t.test("device approval refreshes dashboard", async () => {
        await page.goto("about:blank");
        await page.goto(base + "test.html#device");
        await click("Continue");
        await click("Continue");
        await refreshed(() => click("Allow"));
        await success.waitFor();
      });
    });
  }
});

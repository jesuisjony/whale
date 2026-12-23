import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { createAgent } from "../dist/src/gateway/agents.js";
import { buildGateway } from "../dist/src/gateway/app.js";
import { createWallet } from "../dist/src/gateway/wallets.js";
import { gatewayConfig, ORIGIN, signedInAccount } from "../dist/test/gateway-fixtures.js";
import { migratedSchema, TEST_DATABASE_URL } from "../dist/test/pg-schema.js";

async function addPasskey(page, pool, accountId) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasUserVerification: true, isUserVerified: true },
  });
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const id = randomBytes(32);
  await cdp.send("WebAuthn.addCredential", {
    authenticatorId,
    credential: {
      credentialId: id.toString("base64"),
      isResidentCredential: false,
      rpId: new URL(ORIGIN).hostname,
      privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
      signCount: 0,
    },
  });
  await pool.query("INSERT INTO passkeys (credential_id, account_id, public_key, sign_count, label) VALUES ($1, $2, $3, 0, 'Test')", [
    id.toString("base64url"), accountId, publicKey.export({ type: "spki", format: "der" }),
  ]);
  return async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials[0].signCount;
}

test("owners can narrow agent limits directly and raise them with a passkey", async (t) => {
  assert.ok(TEST_DATABASE_URL, "Set TEST_DATABASE_URL to a test database");
  const { pool, drop } = await migratedSchema();
  t.after(drop);
  const app = await buildGateway({
    config: gatewayConfig(), pool, logger: false, keys: { key: async () => null },
    executor: null, turnkey: null, delegation: null, webDir: "web/dist",
  });
  t.after(() => app.close());
  const { accountId, headers } = await signedInAccount(pool);
  const { walletId } = await createWallet(pool, accountId, { label: "Preview", level: "enclave" });
  const agent = await createAgent(pool, {
    accountId, walletId, name: "Assistant", limits: { chains: ["base"], actions: ["swap"], maxTxUsd: 20, dailyUsd: 40 },
  });
  assert.ok(agent.agentId, agent.refused);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.route(ORIGIN + "/**", async (route) => {
    const request = route.request();
    const response = await app.inject({
      method: request.method(), url: request.url(), payload: request.postDataBuffer() ?? undefined,
      headers: { ...request.headers(), cookie: headers.cookie },
    });
    await route.fulfill({ status: response.statusCode, headers: response.headers, body: response.rawPayload });
  });
  const signCount = await addPasskey(page, pool, accountId);
  await page.goto(ORIGIN + "/wallets/" + walletId);
  const wallet = page.locator("#permission-editor");
  await wallet.getByLabel("Per transaction, USD").waitFor();
  assert.equal(await wallet.getByLabel("Per transaction, USD").inputValue(), "50");
  assert.equal(await wallet.getByLabel("Per day, USD").inputValue(), "100");
  await page.getByRole("button", { name: "Edit limits" }).click();
  const editor = page.getByRole("group", { name: "Edit limits for Assistant" });
  const cap = editor.getByLabel(/Per transaction/);
  assert.equal(await cap.inputValue(), "20");
  assert.equal(await editor.getByLabel(/Per day/).inputValue(), "40");
  assert.ok(await editor.getByLabel("base", { exact: true }).isChecked());
  assert.ok(await editor.getByLabel("swap", { exact: true }).isChecked());
  if (process.env.SCREENSHOT_DIR) {
    for (const [device, width] of [["desktop", 1280], ["mobile", 390]]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [name, panel] of [["wallet", wallet.locator("..")], ["agent", editor]]) {
        await panel.screenshot({ path: join(process.env.SCREENSHOT_DIR, name + "-" + device + ".png") });
      }
    }
  }
  for (const value of ["10", "20"]) {
    await cap.fill(value);
    await editor.getByRole("button", { name: "Save limits" }).click();
    await editor.waitFor({ state: "hidden" });
    await page.reload();
    await page.getByRole("button", { name: "Edit limits" }).click();
    assert.equal(await cap.inputValue(), value);
    assert.equal(await signCount(), value === "10" ? 0 : 1);
  }
});

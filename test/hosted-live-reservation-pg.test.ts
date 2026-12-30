import assert from "node:assert/strict";
import test from "node:test";
import { QUOTE_ASSETS } from "../src/chains.js";
import { loadConfig } from "../src/config.js";
import { liveReservation } from "../src/executor-server/hosted-reservation.js";
import { registerHostedRoutes } from "../src/executor-server/hosted.js";
import { createAgent } from "../src/gateway/agents.js";
import { executorClient } from "../src/gateway/executor-client.js";
import { planSend } from "../src/gateway/mcp-sends.js";
import { DEFAULT_POLICY } from "../src/gateway/policy.js";
import { reserveSend } from "../src/gateway/send-ledger.js";
import { createWallet } from "../src/gateway/wallets.js";
import { buildApp } from "../src/http.js";
import { closeSpendPools } from "../src/spend.js";
import { signedInAccount } from "./gateway-fixtures.js";
import { migratedSchema, TEST_DATABASE_URL } from "./pg-schema.js";

test("only a matching live reservation reaches the executor once, including after an uncertain submission", { skip: !TEST_DATABASE_URL }, async () => {
  const { pool, drop } = await migratedSchema();
  const app = await buildApp({ authTokens: ["executor-token-123456"], logger: false });
  try {
    const database = new URL(TEST_DATABASE_URL!);
    database.searchParams.set("options", "-c search_path=" + (await pool.query("SELECT current_schema() AS name")).rows[0].name);
    const { accountId } = await signedInAccount(pool);
    const created = await createWallet(pool, accountId, { label: "test", level: "enclave" });
    assert.ok("walletId" in created);
    const { walletId } = created;
    const taker = "0x" + "1".repeat(40);
    await pool.query("INSERT INTO passkeys (account_id,credential_id,public_key,label) VALUES ($1,'root',$2,'test')", [accountId, Buffer.from("test")]);
    await pool.query("UPDATE wallets SET live=true,status='active',turnkey_sub_org_id='org',turnkey_wallet_id='managed',turnkey_delegate_user_id='delegate',root_credential_id='root' WHERE id=$1", [walletId]);
    await pool.query("INSERT INTO wallet_addresses (wallet_id,family,address) VALUES ($1,'evm',$2)", [walletId, taker]);
    const limits = { chains: ["arbitrum"], actions: DEFAULT_POLICY.actions, maxTxUsd: 10, dailyUsd: 20 };
    const bot = await createAgent(pool, { accountId, walletId, limits, name: "test" });
    assert.ok("agentId" in bot);
    const scope = { accountId, walletId, agentId: bot.agentId };
    const agent = { ...scope, limits, policy: DEFAULT_POLICY, walletStatus: "active", live: true };
    const config = { live: true, killSwitch: false, enabledChainKeys: new Set(loadConfig({}).enabledChainKeys) };
    const token = "h".repeat(40);
    let calls = 0;
    let stopped = false;
    const live = {
      config, organization: "org", publicKey: "delegate", killSwitchEnabled: async () => stopped,
      signer: { backend: "turnkey" as const, evmAddress: () => taker, solanaAddress: () => null },
      send: async () => {
        if (++calls === 2) throw new Error("submission uncertain");
        return { kind: "swap", broadcast: true };
      },
    };
    const signedFor: string[] = [];
    let wrongTenant = false;
    const access = {
      ...live,
      forOrganization: (organization: string) => ({
        ...live, organization: wrongTenant ? "different" : organization,
        send: async () => {
          signedFor.push(organization);
          return live.send();
        },
      }),
    };
    registerHostedRoutes(app, { databaseUrl: database.href, token, live: access });
    const ready = async (delegatePublicKey: string) => (await app.inject({
      method: "POST", url: "/hosted/live", headers: { authorization: "Bearer " + token }, payload: { walletId, delegatePublicKey },
    })).json().live;
    assert.equal(await ready("wrong-delegate"), false);
    assert.equal(await ready("delegate"), true);
    config.enabledChainKeys.add("blast");
    assert.equal(await ready("delegate"), false);
    config.enabledChainKeys.delete("blast");
    stopped = true;
    assert.equal(await ready("delegate"), false);
    stopped = false;
    const post = (payload: object) => app.inject({ method: "POST", url: "/hosted/commands", headers: { authorization: "Bearer " + token }, payload });
    const request = async (idempotencyKey: string) => {
      const command = { kind: "swap", mode: "live", chainKey: "arbitrum", taker, sellToken: "0x" + "2".repeat(40), buyToken: "0x" + "3".repeat(40), sellAmount: "1000000", slippageBps: 50, idempotencyKey } as const;
      const reservation = await reserveSend(pool, agent, command, { day: new Date().toISOString().slice(0, 10), usd: 1 }, false, "swap", null);
      assert.equal(reservation.kind, "reserved");
      return { ...scope, delegatePublicKey: "delegate", command, issuedAt: reservation.issuedAt };
    };
    const first = await request("first-send");
    config.live = false;
    assert.equal((await post(first)).statusCode, 400);
    config.live = true;
    config.killSwitch = true;
    assert.equal((await post(first)).statusCode, 400);
    config.killSwitch = false;
    config.enabledChainKeys.delete("arbitrum");
    assert.equal((await post(await request("disabled-chain"))).statusCode, 403);
    config.enabledChainKeys.add("arbitrum");
    wrongTenant = true;
    assert.equal((await post(await request("wrong-tenant"))).statusCode, 403);
    wrongTenant = false;
    assert.equal((await post({ ...await request("bad-delegate"), delegatePublicKey: "wrong" })).statusCode, 403);
    stopped = true;
    assert.equal((await post(await request("kill-switch"))).statusCode, 403);
    stopped = false;
    await pool.query("UPDATE wallets SET live=false WHERE id=$1", [walletId]);
    assert.equal(await ready("delegate"), false);
    assert.equal((await post(await request("preview-wallet"))).statusCode, 403);
    await pool.query("UPDATE wallets SET live=true,turnkey_sub_org_id='' WHERE id=$1", [walletId]);
    assert.equal(await ready("delegate"), false);
    assert.equal((await post(await request("missing-org"))).statusCode, 403);
    await pool.query("UPDATE wallets SET turnkey_sub_org_id='org' WHERE id=$1", [walletId]);

    const altered = await request("different-payload");
    assert.equal((await post({ ...altered, command: { ...altered.command, sellAmount: "2" } })).statusCode, 403);
    assert.equal(calls, 0);
    assert.equal((await post(first)).json().broadcast, true);
    assert.equal((await post(first)).json().broadcast, true);
    assert.equal((await post({ ...first, command: { ...first.command, sellAmount: "2" } })).statusCode, 400);
    assert.equal((await post({ ...first, walletId: accountId })).statusCode, 400);
    assert.equal(calls, 1);
    assert.deepEqual(signedFor, ["org"]);
    await pool.query("UPDATE wallets SET turnkey_sub_org_id='second-org' WHERE id=$1", [walletId]);
    const unknown = await request("uncertain");
    assert.equal((await post(unknown)).statusCode, 500);
    assert.equal((await post(unknown)).statusCode, 409);
    assert.equal(calls, 2);
    assert.deepEqual(signedFor, ["org", "second-org"]);
    await pool.query("UPDATE wallets SET turnkey_sub_org_id='org' WHERE id=$1", [walletId]);
    const client = executorClient({ url: new URL("http://executor.internal"), token }, async (url, init) => {
      const reply = await app.inject({ method: "POST", url: new URL(String(url)).pathname, headers: init?.headers as Record<string, string>, payload: String(init?.body) });
      return new Response(reply.body, { status: reply.statusCode });
    }, "delegate");
    assert.equal(await client.live?.(walletId), true);
    const command = { ...first.command, sellToken: QUOTE_ASSETS.arbitrum.find((asset) => asset.symbol === "USDC")!.address, idempotencyKey: "gateway-retry" };
    const submit = () => planSend(pool, client, agent, "swap", command, taker);
    const sent = await submit();
    assert.deepEqual(sent, { ok: true, value: { kind: "swap", broadcast: true } });
    assert.deepEqual(await submit(), sent);
    assert.equal(calls, 3);

    const solana = "So11111111111111111111111111111111111111112";
    await pool.query("INSERT INTO wallet_addresses (wallet_id,family,address) VALUES ($1,'solana',$2)", [walletId, solana]);
    const policy = { ...DEFAULT_POLICY, actions: ["bridge" as const] };
    await pool.query("UPDATE policies SET document = $2 WHERE wallet_id = $1", [walletId, policy]);
    const bridgeLimits = { ...limits, chains: ["arbitrum", "base", "solana"], actions: policy.actions };
    const bridgeBot = await createAgent(pool, { accountId, walletId, limits: bridgeLimits, name: "bridge" });
    assert.ok("agentId" in bridgeBot);
    const bridgeAgent = { ...agent, agentId: bridgeBot.agentId, limits: bridgeLimits, policy };
    const executor = { ...live, signer: { ...live.signer, solanaAddress: () => solana } };
    const reserveBridge = async (toChainKey: string, to: string, usd: number) => {
      const idempotencyKey = "bridge-" + toChainKey + "-" + usd;
      const bridge = { kind: "bridge", mode: "live", fromChainKey: "arbitrum", toChainKey, sender: taker, asset: "USDC", amount: "1000000", to, idempotencyKey } as const;
      const reservation = await reserveSend(pool, bridgeAgent, bridge, { day: new Date().toISOString().slice(0, 10), usd }, false, "bridge", null);
      assert.equal(reservation.kind, "reserved");
      return () => liveReservation(database.href, executor, { ...scope, agentId: bridgeBot.agentId, idempotencyKey }, bridge, reservation.issuedAt);
    };
    const evmGrant = await reserveBridge("base", taker, 1);
    assert.deepEqual(await evmGrant(), { sender: taker, usd: 1 });
    const solanaGrant = await reserveBridge("solana", solana, 1);
    assert.deepEqual(await solanaGrant(), { sender: taker, usd: 1 });
    const overCap = await reserveBridge("base", taker, limits.maxTxUsd + 1);
    assert.equal(await overCap(), null);
    await pool.query("DELETE FROM wallet_addresses WHERE wallet_id = $1 AND family = 'solana'", [walletId]);
    assert.equal(await solanaGrant(), null);
  } finally {
    await app.close();
    await closeSpendPools();
    await drop();
  }
});

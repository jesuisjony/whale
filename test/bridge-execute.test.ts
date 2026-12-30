import bs58 from "bs58";
import { mayanCall } from "./bridge-mayan.js";
import { BRIDGE_TOKENS, SOLANA_CHAIN_ID } from "../src/signing-policy/bridge-tokens.js";
import { fetchBridgeQuotes, firmBridgeCall } from "../src/aggregators/bridge.js";
import { screenToken } from "../src/screening.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import pg from "pg";
import { decodeFunctionData, encodeFunctionData, erc20Abi, keccak256, pad, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { BridgeCall } from "../src/aggregators/bridge.js";
import { RELAY_QUOTE_ONLY, executeBridge, type BridgeDeps, type BridgeOrder, type BridgeReads, type BridgeSpend } from "../src/bridge/execute.js";
import { hostedLive } from "../src/executor-server/hosted-live.js";
import { createExecutor } from "../src/executor-server.js";
import { liveBridge } from "../src/local-bridge.js";
import { bridgeSpend } from "../src/bridge/spend.js";
import type { BridgeStatus } from "../src/bridge/status.js";
import { evmContext, type EvmReceipt, type EvmRpc, type SendIo } from "../src/broadcast/shared.js";
import { commandDeps } from "../src/command-callers.js";
import { run as runCommand } from "../src/commands.js";
import { assertLiveEdges, loadConfig } from "../src/config.js";
import { withPolicy, type TransactionSigner } from "../src/managed-signer.js";
import { createNonceManager } from "../src/nonce.js";
import type { BridgeProvider, BridgeQuote, BridgeRoute } from "../src/rebalance.js";
import { ACROSS_SPOKE_POOL_ABI, LIFI_ACROSS_ABI, bridgeTerms } from "../src/signing-policy.js";
import { closeSpendPools, reconcileReserved, spendJournal } from "../src/spend.js";

type Fixture = { route: { amount: string; from: string; recipient: string; sell: string; buy: string }; tx: { to: Hex; data: Hex; value: string } };
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../test/fixtures/bridge/${name}.json`, import.meta.url), "utf8")) as Fixture;
const lifi = fixture("lifi-start-base-arbitrum");
const swapAndStart = fixture("lifi-swap-and-start-base-arbitrum");
const across = fixture("across-base-arbitrum");
const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const OWN = account.address;
const ATTACKER = "0x00000000000000000000000000000000000bad00";
const config = loadConfig({ RPC_URL_8453: "https://base.invalid", ENABLED_CHAINS: "base,arbitrum", ALLOW_HOT_APPROVAL: "true", MAX_BRIDGE_FEE_BPS: "100" });

const route: BridgeRoute = {
  source: { chainKey: "base", address: OWN },
  destination: { chainKey: "arbitrum", address: OWN },
  sell: { symbol: "USDC", address: lifi.route.sell, decimals: 6 },
  buy: { symbol: "USDC", address: lifi.route.buy, decimals: 6 },
  amount: lifi.route.amount,
  amountInUsd: 2,
};

function signer(raw: Hex[], policy = config): TransactionSigner {
  const inner: TransactionSigner = {
    backend: "keystore",
    evmAddress: () => OWN,
    solanaAddress: () => null,
    async signEvm(input) {
      const signed = await account.signTransaction({ chainId: input.chainId, to: input.to, data: input.data, value: input.value, gas: input.gas, nonce: input.nonce, maxFeePerGas: input.maxFeePerGas, maxPriorityFeePerGas: input.maxPriorityFeePerGas, type: "eip1559" });
      raw.push(signed);
      return signed;
    },
    signSolana: async () => {
      throw new Error("no solana");
    },
    signHyperliquid: async () => {
      throw new Error("no hyperliquid");
    },
  };
  return withPolicy(inner, policy);
}

function chain(checkChain: EvmRpc["checkChain"] = async () => undefined, mine = true) {
  const sent: Hex[] = [];
  const receipts = new Map<string, EvmReceipt>();
  const rpc: EvmRpc = {
    fees: async () => ({ maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000_000n }),
    pendingNonce: async () => 7 + sent.length,
    confirmedNonce: async () => 7,
    estimateGas: async () => 250_000n,
    simulate: async () => undefined,
    sendRaw: async (signed) => {
      sent.push(signed);
      if (mine) receipts.set(keccak256(signed), { status: "success", gasUsed: 200_000n, effectiveGasPrice: 1n, l1Fee: 0n });
    },
    receipt: async (hash) => receipts.get(hash) ?? null,
    seen: async (hash) => receipts.has(hash),
    balance: async () => 10n ** 20n,
    checkChain,
  };
  let clock = 0;
  const io: SendIo = {
    evm: () => rpc,
    solana: () => {
      throw new Error("no solana");
    },
    nonces: createNonceManager(),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    confirmTimeoutMs: 1_000,
    pollMs: 100,
  };
  return { sent, io };
}

type Harness = { deps: BridgeDeps; raw: Hex[]; sent: Hex[]; spend: string[]; simulated: number[] };

function harness(options: { config?: typeof config; call?: BridgeCall | null; allowance?: bigint; screen?: "allow" | "deny"; reserve?: "reserved" | "exists" | "cap"; simulate?: BridgeReads["simulate"]; broadcast?: boolean; statuses?: BridgeStatus["state"][]; checkChain?: EvmRpc["checkChain"]; mine?: boolean } = {}): Harness {
  const raw: Hex[] = [];
  const spend: string[] = [];
  const simulated: number[] = [];
  const { sent, io } = chain(options.checkChain, options.mine);
  const evm = evmContext({ config: options.config ?? config, signer: signer(raw, options.config ?? config), io, onTx: async () => undefined, fetchImpl: fetch, secrets: [] }, "base", ["http://base.invalid"]);
  const ledger: BridgeSpend = {
    reserve: async (key, usd) => (spend.push(`reserve ${key} ${usd}`), options.reserve ?? "reserved"),
    release: async (key) => void spend.push(`release ${key}`),
    commit: async (key) => void spend.push(`commit ${key}`),
    record: async (key, tx) => void spend.push(`record ${key} ${tx.outcome}`),
  };
  const statuses = [...(options.statuses ?? ["pending", "landed"])];
  const deps: BridgeDeps = {
    evm,
    reads: {
      allowance: async () => options.allowance ?? 0n,
      simulate:
        options.simulate ??
        (async (_from, calls) => {
          simulated.push(calls.length);
          return calls.map(() => 200_000n);
        }),
    },
    firm: async () => (options.call === undefined ? { to: lifi.tx.to, data: lifi.tx.data, value: 0n, gas: null } : options.call),
    screen: async () => options.screen ?? "allow",
    spend: ledger,
    status: async (lookup) => ({ provider: lookup.provider, state: statuses.shift() ?? "landed", sourceTx: lookup.txHash, destinationTx: null, detail: "" }),
    broadcast: options.broadcast ?? false,
    trackTimeoutMs: 10_000,
  };
  return { deps, raw, sent, spend, simulated };
}

const order = (provider: BridgeProvider = "lifi") => ({ idempotencyKey: "k1", route, provider });

test("with MAX_BRIDGE_FEE_BPS unset a bridge has no fee floor and signs", async () => {
  const run = harness({ config: loadConfig({ RPC_URL_8453: "http://base.invalid", ENABLED_CHAINS: "base,arbitrum", ALLOW_HOT_APPROVAL: "true" }) });
  const result = await executeBridge(run.deps, order());
  assert.equal(result.status, "signed", JSON.stringify(result));
  assert.ok(run.raw.length > 0);
});

test("a cheaper quote-only Relay plan shows the cheapest executable alternative inside the fee cap", async () => {
  const command = { kind: "bridge" as const, fromChainKey: "base", destination: route.destination, asset: "USDC", amount: route.amount };
  const fetchImpl: typeof fetch = async (input) => {
    const host = new URL(String(input)).host;
    if (host === "li.quest") return Response.json({ action: { fromAmount: route.amount, toAddress: OWN }, estimate: { toAmount: "1990000" } });
    if (host === "app.across.to") return Response.json({ inputAmount: route.amount, expectedOutputAmount: "1995000", fees: {} });
    if (host === "api.relay.link") return Response.json({ details: { recipient: OWN, currencyIn: { amount: route.amount }, currencyOut: { amount: "1999000" } }, fees: {} });
    throw new Error(`unexpected host ${host}`);
  };
  for (const maxFee of ["100", "10"]) {
    const env = { OWNER_WITHDRAW_ADDRESSES: OWN, TURNKEY_EVM_ADDRESS: OWN, MAX_BRIDGE_FEE_BPS: maxFee };
    const result = await runCommand(command, commandDeps(env, command, fetchImpl));
    assert.equal(result.kind, "bridge");
    assert.equal(result.plan.kind, "would_send");
    assert.deepEqual(result.quotes.map(({ provider, executable }) => [provider, executable]), [["relay", false], ["across", true], ["lifi", true]]);
    assert.deepEqual(result.plan.quote, result.quotes[0]);
    assert.deepEqual(result.plan.executableAlternative, maxFee === "100" ? result.quotes[1] : null);
  }
});

test("a local live bridge takes the cheapest LI.FI or Across quote, skips Relay, and ends signed and unsent", async () => {
  const run = harness();
  const orders: BridgeOrder[] = [];
  const env = { OWNER_WITHDRAW_ADDRESSES: OWN, ENABLED_CHAINS: "base,arbitrum", MAX_USD_PER_TRADE: "5", DAILY_USD_CAP: "10", MAX_BRIDGE_USD: "5", DAILY_BRIDGE_USD_CAP: "10", MAX_BRIDGE_FEE_BPS: "100" };
  const destination = { chainKey: "arbitrum", address: OWN };
  const quotes: BridgeQuote[] = [
    { provider: "relay", executable: false, feeUsd: 0.001, amountInUsd: 2, destination },
    { provider: "across", executable: true, feeUsd: 0.01, amountInUsd: 2, destination },
    { provider: "lifi", executable: true, feeUsd: 0.005, amountInUsd: 2, destination },
  ];
  const runner = { quotes: async () => quotes, execute: (item: BridgeOrder) => (orders.push(item), executeBridge(run.deps, item)) };
  const command = { kind: "bridge" as const, mode: "live" as const, idempotencyKey: "k1", fromChainKey: "base" as const, destination: { chainKey: "arbitrum" as const, address: OWN }, asset: "USDC", amount: lifi.route.amount };
  const result = await liveBridge({ config: loadConfig(env), owner: OWN, tierFor: undefined, jobs: [], runner }, command);
  assert.equal(result.status, "signed", JSON.stringify(result));
  assert.equal(result.provider, "lifi");
  assert.equal(result.broadcast, false);
  assert.deepEqual(orders.map((item) => [item.provider, item.route.source, item.route.amountInUsd]), [["lifi", { chainKey: "base", address: OWN }, 2]]);
  assert.deepEqual(run.sent, []);
  assert.deepEqual(run.spend, ["reserve bridge:k1 2", "release bridge:k1"]);
});

test("a live bridge with WHALE_BROADCAST off ends at a signed approval and bridge that pay this wallet on Arbitrum", async () => {
  const run = harness();
  const result = await executeBridge(run.deps, order());
  assert.equal(result.status, "signed", JSON.stringify(result));
  assert.deepEqual(result.status === "signed" && result.txs.map((tx) => [tx.purpose, tx.nonce]), [["approve", 7], ["bridge", 8]]);
  assert.deepEqual(run.simulated, [2]);
  assert.deepEqual(run.sent, []);
  assert.deepEqual(run.spend, ["reserve bridge:k1 2", "release bridge:k1"]);
  const [approval, bridge] = run.raw.map((signed) => parseTransaction(signed));
  assert.ok(approval && bridge);
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: approval.data ?? "0x" }).args, [lifi.tx.to, 2_000_000n]);
  assert.equal(bridge.chainId, 8453);
  const terms = bridgeTerms(bridge.data ?? "0x");
  assert.equal(terms?.recipient.toLowerCase(), OWN.toLowerCase());
  assert.equal(terms?.destinationChainId, 42161n);
});

test("the real LI.FI swap-then-bridge quote signs its approval and bridge for the whole deposit, fee step included", async () => {
  const run = harness({ call: { to: swapAndStart.tx.to, data: swapAndStart.tx.data, value: 0n, gas: null } });
  const result = await executeBridge(run.deps, order());
  assert.equal(result.status, "signed", JSON.stringify(result));
  const [approval, bridge] = run.raw.map((signed) => parseTransaction(signed));
  assert.ok(approval && bridge);
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: approval.data ?? "0x" }).args, [swapAndStart.tx.to, 2_000_000n]);
  assert.equal(bridge.data, swapAndStart.tx.data);
  assert.deepEqual(run.spend, ["reserve bridge:k1 2", "release bridge:k1"]);
});

test("a relay that answers another chain refuses a held or live bridge before it signs and releases the spend", async () => {
  for (const broadcast of [false, true]) {
    const run = harness({
      broadcast,
      checkChain: async () => {
        throw new Error("MEV_RPC_URL_8453 answered eth_chainId with chain 1");
      },
    });
    const result = await executeBridge(run.deps, order());
    assert.equal(result.status, "skipped", `broadcast ${broadcast}`);
    assert.match(result.status === "skipped" ? result.reason : "", /answered eth_chainId with chain 1/);
    assert.deepEqual(run.raw, [], `broadcast ${broadcast}`);
    assert.deepEqual(run.sent, []);
    assert.deepEqual(run.spend, ["reserve bridge:k1 2", "release bridge:k1"]);
  }
});

test("an Across bridge whose allowance is already set signs only the deposit", async () => {
  const run = harness({ call: { to: across.tx.to, data: across.tx.data, value: 0n, gas: null }, allowance: 2_000_000n });
  const result = await executeBridge(run.deps, order("across"));
  assert.equal(result.status, "signed", JSON.stringify(result));
  assert.deepEqual(result.status === "signed" && result.txs.map((tx) => tx.purpose), ["bridge"]);
  assert.deepEqual(run.simulated, [1]);
  const signed = bridgeTerms(parseTransaction(run.raw[0] ?? "0x").data ?? "0x");
  assert.equal(signed?.exclusivity, 0);
  assert.equal(BigInt(signed?.exclusiveRelayer ?? "0x1"), 0n);
  assert.equal(bridgeTerms(across.tx.data)?.exclusivity, 3);
});

test("a bridge whose route fee is above MAX_BRIDGE_FEE_BPS is skipped before it reserves or signs", async () => {
  const run = harness({ config: loadConfig({ RPC_URL_8453: "http://base.invalid", ENABLED_CHAINS: "base,arbitrum", ALLOW_HOT_APPROVAL: "true", MAX_BRIDGE_FEE_BPS: "30" }) });
  const result = await executeBridge(run.deps, order());
  assert.equal(result.status, "skipped");
  assert.match(result.status === "skipped" ? result.reason : "", /lifi minimum output is under the 30 bps bridge fee cap/);
  assert.deepEqual(run.spend, []);
  assert.deepEqual(run.raw, []);
});

test("Relay and deBridge stay quote-only and reserve nothing", async () => {
  for (const [provider, reason] of [["relay", RELAY_QUOTE_ONLY], ["debridge", /fixed fee in the source chain's native coin/]] as const) {
    const run = harness();
    const result = await executeBridge(run.deps, order(provider));
    assert.equal(result.status, "skipped");
    assert.match(result.status === "skipped" ? result.reason : "", typeof reason === "string" ? new RegExp(reason.slice(0, 20)) : reason);
    assert.deepEqual(run.spend, []);
  }
});

test("a bridge is refused before any reservation when screening denies a token or the calldata strays from the route", async () => {
  const lifiArgs = decodeFunctionData({ abi: LIFI_ACROSS_ABI, data: lifi.tx.data }).args as unknown as [Record<string, unknown>, Record<string, unknown>];
  const paysAttacker = encodeFunctionData({
    abi: LIFI_ACROSS_ABI,
    functionName: "startBridgeTokensViaAcrossV4",
    args: [{ ...lifiArgs[0], receiver: ATTACKER }, { ...lifiArgs[1], receiverAddress: pad(ATTACKER, { size: 32 }) }] as never,
  });
  const acrossArgs = [...decodeFunctionData({ abi: ACROSS_SPOKE_POOL_ABI, data: across.tx.data }).args];
  acrossArgs[5] = 1_000_000n;
  const lowOutput = encodeFunctionData({ abi: ACROSS_SPOKE_POOL_ABI, functionName: "deposit", args: acrossArgs as never });
  const [bridgeData, swaps, acrossData] = decodeFunctionData({ abi: LIFI_ACROSS_ABI, data: swapAndStart.tx.data }).args as unknown as [Record<string, unknown>, Record<string, unknown>[], Record<string, unknown>];
  const swapToAttacker = encodeFunctionData({ abi: LIFI_ACROSS_ABI, functionName: "swapAndStartBridgeTokensViaAcrossV4", args: [bridgeData, swaps.map((swap) => ({ ...swap, callTo: ATTACKER, approveTo: ATTACKER })), acrossData] as never });
  const cases: [Parameters<typeof harness>[0], BridgeProvider, RegExp][] = [
    [{ screen: "deny" }, "lifi", /screening denied/],
    [{ call: null }, "lifi", /lifi returned no bridge transaction/],
    [{ call: { to: ATTACKER, data: lifi.tx.data, value: 0n, gas: null } }, "lifi", /not its verified contract on base/],
    [{ call: { to: lifi.tx.to, data: paysAttacker, value: 0n, gas: null } }, "lifi", /pays 0x00000000000000000000000000000000000bad00, not the route's destination/],
    [{ call: { to: across.tx.to, data: lowOutput, value: 0n, gas: null } }, "across", /minimum output is under the 100 bps bridge fee cap/],
    [{ call: { to: lifi.tx.to, data: lifi.tx.data, value: 1n, gas: null } }, "lifi", /attached native value/],
    [{ call: { to: swapAndStart.tx.to, data: swapToAttacker, value: 0n, gas: null } }, "lifi", /the LI\.FI swap step calls 0x00000000000000000000000000000000000bad00, which is not a listed LI\.FI step target/],
  ];
  for (const [options, provider, reason] of cases) {
    const run = harness(options);
    const result = await executeBridge(run.deps, order(provider));
    assert.equal(result.status, "skipped", String(reason));
    assert.match(result.status === "skipped" ? result.reason : "", reason);
    assert.deepEqual(run.spend, [], String(reason));
    assert.deepEqual(run.raw, []);
  }
});

test("the daily bridge cap and a repeated key stop the bridge before it signs", async () => {
  for (const [reserve, reason] of [["cap", "bridge daily cap"], ["exists", "duplicate bridge"]] as const) {
    const run = harness({ reserve });
    assert.deepEqual(await executeBridge(run.deps, order()), { status: "skipped", reason });
    assert.deepEqual(run.raw, []);
  }
});

test("a bridge that fails simulation signs nothing and releases its reservation", async () => {
  const run = harness({
    simulate: async () => {
      throw new Error("ERC20: transfer amount exceeds balance");
    },
  });
  const result = await executeBridge(run.deps, order());
  assert.equal(result.status, "skipped");
  assert.match(result.status === "skipped" ? result.reason : "", /simulation rejected the bridge: ERC20: transfer amount exceeds balance/);
  assert.deepEqual(run.spend, ["reserve bridge:k1 2", "release bridge:k1"]);
  assert.deepEqual(run.raw, []);
});

test("with broadcast on, the bridge sends, commits its spend, and tracks the transfer until it lands", async () => {
  const run = harness({ broadcast: true, statuses: ["not_found", "pending", "landed"] });
  const result = await executeBridge(run.deps, order());
  assert.equal(result.status, "sent", JSON.stringify(result));
  assert.equal(run.sent.length, 2);
  assert.deepEqual(run.spend, ["reserve bridge:k1 2", "record bridge:k1 pending", "commit bridge:k1"]);
  assert.equal(result.status === "sent" && result.transfer?.state, "landed");
  assert.equal(result.status === "sent" && result.transfer?.sourceTx, keccak256(run.sent[1] ?? "0x"));
});

test("a bridge whose status stays unknown keeps its reservation once the source transaction lands", async () => {
  const run = harness({ broadcast: true, statuses: Array.from({ length: 200 }, () => "unknown" as const) });
  const result = await executeBridge(run.deps, order());
  assert.equal(result.status, "sent", JSON.stringify(result));
  assert.deepEqual(run.spend, ["reserve bridge:k1 2", "record bridge:k1 pending", "commit bridge:k1"]);
  assert.equal(result.status === "sent" && result.transfer?.state, "unknown");
  assert.equal(result.reason, "bridge unknown");
});

test("a bridge that landed keeps its reservation and reports sent when the spend commit fails", async () => {
  const run = harness({ broadcast: true });
  run.deps.spend = { ...run.deps.spend, commit: async () => Promise.reject(new Error("db connection reset")) };
  const result = await executeBridge(run.deps, order());
  assert.equal(result.status, "sent", JSON.stringify(result));
  assert.equal(run.sent.length, 2);
  assert.match(result.reason, /db connection reset/);
  assert.deepEqual(run.spend, ["reserve bridge:k1 2", "record bridge:k1 pending"]);
});

test("a bridge whose spend record fails sends no bridge transaction and releases its reservation", async () => {
  const run = harness({ broadcast: true, allowance: 2_000_000n });
  run.deps.spend = { ...run.deps.spend, record: async () => Promise.reject(new Error("db connection reset")) };
  const result = await executeBridge(run.deps, order());
  assert.equal(result.status, "skipped", JSON.stringify(result));
  assert.deepEqual(run.sent, []);
  assert.deepEqual(run.spend, ["reserve bridge:k1 2", "release bridge:k1"]);
});

test("reconcile keeps a sent bridge reserved until its source tx lands, after a confirm timeout or a failed commit", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL as string;
  const day = `${2100 + Math.floor(Math.random() * 800)}-03-01`;
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const keys: string[] = [];
  try {
    for (const failure of ["confirm timeout", "commit failed"] as const) {
      const run = harness({ broadcast: true, allowance: 2_000_000n, mine: failure === "commit failed" });
      const spend = bridgeSpend(spendJournal(databaseUrl, { dailyUsdCap: 100 }, () => day), 10);
      run.deps.spend = failure === "commit failed" ? { ...spend, commit: async () => Promise.reject(new Error("db connection reset")) } : spend;
      const id = randomUUID();
      const key = `bridge:${id}`;
      keys.push(key);
      const result = await executeBridge(run.deps, { idempotencyKey: id, route, provider: "lifi" });
      assert.equal(result.status, failure === "commit failed" ? "sent" : "skipped", JSON.stringify(result));
      const hashes = run.sent.map((signed) => keccak256(signed));
      assert.ok(hashes.length > 0, failure);
      await client.query("UPDATE spend_journal SET reserved_at = now() - interval '1 hour' WHERE idempotency_key = $1", [key]);
      const settle = async (outcome: "pending" | "landed") => {
        await reconcileReserved(databaseUrl, 10, async (aged) => (hashes.includes(aged.txHash as Hex) ? outcome : null), () => undefined);
        return (await client.query<{ status: string }>("SELECT status FROM spend_journal WHERE idempotency_key = $1", [key])).rows[0]?.status;
      };
      assert.equal(await settle("pending"), "reserved", `${failure}: a bridge whose source tx is still pending keeps its reservation`);
      assert.equal(await spend.reserve(`bridge:${randomUUID()}`, 9), "cap", `${failure}: the pending bridge still counts against the bridge cap`);
      assert.equal(await settle("landed"), "committed", `${failure}: a landed source tx commits the bridge`);
    }
    const approvalOnly = harness({ broadcast: true, allowance: 0n, mine: false });
    approvalOnly.deps.spend = bridgeSpend(spendJournal(databaseUrl, { dailyUsdCap: 100 }, () => day), 10);
    const approvalId = randomUUID();
    const approvalKey = `bridge:${approvalId}`;
    keys.push(approvalKey);
    assert.equal((await executeBridge(approvalOnly.deps, { idempotencyKey: approvalId, route, provider: "lifi" })).status, "skipped");
    await client.query("UPDATE spend_journal SET reserved_at = now() - interval '1 hour' WHERE idempotency_key = $1", [approvalKey]);
    await reconcileReserved(databaseUrl, 10, async () => "pending", () => undefined);
    assert.equal((await client.query<{ status: string }>("SELECT status FROM spend_journal WHERE idempotency_key = $1", [approvalKey])).rows[0]?.status, "released");
  } finally {
    await client.query("DELETE FROM spend_journal WHERE spent_on = $1::date", [day]);
    await client.query("DELETE FROM signed_tx WHERE idempotency_key = ANY($1)", [keys]);
    await client.end();
    await closeSpendPools();
  }
});

test("a bridge that needs an approval waits for the root-quorum approval while ALLOW_HOT_APPROVAL is off", async () => {
  const run = harness({ config: loadConfig({ RPC_URL_8453: "http://base.invalid", ENABLED_CHAINS: "base,arbitrum", MAX_BRIDGE_FEE_BPS: "100" }) });
  const result = await executeBridge(run.deps, order());
  assert.equal(result.status, "skipped");
  assert.match(result.status === "skipped" ? result.reason : "", /has no USDC allowance and ALLOW_HOT_APPROVAL is off/);
  assert.deepEqual(run.spend, []);
});

test("live bridges reject Solana in either direction before reserving or signing", async () => {
  for (const side of ["source", "destination"] as const) {
    const run = harness({ broadcast: true });
    const result = await executeBridge(run.deps, {
      ...order(),
      route: { ...route, [side]: { ...route[side], chainKey: "solana" } },
    });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /EVM chains only/);
    assert.deepEqual(run.spend, []);
    assert.deepEqual(run.raw, []);
  }
});

for (const withdrawAllowlist of [[OWN], []]) test(`without swap settings the hosted bridge adapter signs and submits a recorded Across route only inside the reservation with ${withdrawAllowlist.length} saved destinations`, async () => {
  const live = { ...config, live: true, databaseUrl: "postgres://unused", withdrawAllowlist };
  assertLiveEdges(live, {});
  const run = harness({ config: live, broadcast: true, allowance: BigInt(route.amount), call: { to: across.tx.to, data: across.tx.data, value: 0n, gas: null } });
  const managed = { ...signer(run.raw, live), backend: "turnkey" as const };
  const runtime = createExecutor(live, managed, null).deps;
  runtime.killSwitchEnabled = async () => false;
  const send = hostedLive(live, managed, runtime, undefined, ({ signer }) => ({
    quotes: async () => [{ provider: "across", executable: true, feeUsd: 0.01, amountInUsd: 2, destination: route.destination }],
    execute: (item) => executeBridge({ ...run.deps, evm: { ...run.deps.evm, signer } }, item),
  }));
  const command = { kind: "bridge", mode: "live", fromChainKey: "base", toChainKey: "arbitrum", asset: "USDC", sender: OWN, to: OWN, amount: route.amount, idempotencyKey: "bridge-01" } as const;
  assert.equal((await send({ ...command, to: ATTACKER }, 2, OWN, "agent")).status, "skipped");
  assert.equal((await send(command, 1, OWN, "agent")).status, "skipped");
  assert.equal(run.raw.length, 0);
  const result = await send(command, 2, OWN, "agent");
  assert.equal(result.status, "sent", JSON.stringify(result));
  assert.equal(run.raw.length, 1);
  const tx = parseTransaction(run.raw[0]!);
  const terms = bridgeTerms(tx.data ?? "0x");
  assert.equal(terms?.outputToken.toLowerCase(), route.buy.address.toLowerCase());
  assert.equal(terms?.destinationCall, false);
  assert.equal(tx.chainId, 8453);
  assert.equal(tx.value ?? 0n, 0n);
  assert.deepEqual(run.sent, run.raw);
});

test("AcrossV4 signs the native deposit value and needs no token approval", async () => {
  const [bridge, acrossData] = decodeFunctionData({ abi: [LIFI_ACROSS_ABI[0]], data: lifi.tx.data }).args;
  const sell = { symbol: "ETH", ...BRIDGE_TOKENS.ETH[8453] };
  const value = 10n ** 15n;
  const data = encodeFunctionData({
    abi: LIFI_ACROSS_ABI, functionName: "startBridgeTokensViaAcrossV4",
    args: [
      { ...bridge, sendingAssetId: sell.address as Hex, minAmount: value },
      { ...acrossData, sendingAssetId: pad(BRIDGE_TOKENS.WETH[8453].address as Hex), receivingAssetId: pad(BRIDGE_TOKENS.WETH[42161].address as Hex), outputAmount: value },
    ],
  });
  const item = { ...order(), route: { ...route, sell, buy: sell, amount: value.toString() } };
  for (const attached of [value, value - 1n]) {
    const run = harness({ call: { to: lifi.tx.to, data, value: attached, gas: null } });
    run.deps.reads.allowance = async () => assert.fail("native ETH has no allowance");
    const result = await executeBridge(run.deps, item);
    assert.equal(result.status, attached === value ? "signed" : "skipped", JSON.stringify(result));
    assert.deepEqual(run.raw.map((raw) => parseTransaction(raw).value), attached === value ? [value] : []);
    assert.deepEqual(run.sent, []);
  }
});

const solRecipient = bs58.encode(new Uint8Array(32).fill(23));
const deliveryConfig = { ...config, enabledChainKeys: new Set(["base", "solana", "polygon", "arbitrum", "bnb", "monad"]), withdrawAllowlist: [solRecipient, OWN] };

test("Base USDC funds gas and Solana USDC through the same LI.FI quote, firm, simulation and signing checks", async () => {
  for (const [chainKey, destination, symbol] of [
    ["arbitrum", 42161, "ETH"], ["polygon", 137, "POL"], ["bnb", 56, "BNB"], ["monad", 143, "MON"],
    ["solana", SOLANA_CHAIN_ID, "SOL"], ["solana", SOLANA_CHAIN_ID, "USDC"],
  ] as const) {
    const buy = { symbol, ...BRIDGE_TOKENS[symbol][destination] };
    const recipient = chainKey === "solana" ? solRecipient : OWN;
    const output = BigInt(route.amount) * 10n ** BigInt(buy.decimals - route.sell.decimals);
    const data = mayanCall({ owner: OWN, recipient, destination, amount: BigInt(route.amount), output, solanaUsdc: symbol === "USDC" });
    const delivery = { ...route, buy, destination: { chainKey, address: recipient }, buyPriceUsd: 1 };
    const requests: URL[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      const request = new URL(String(url));
      if (request.host !== "li.quest") return Response.json({});
      requests.push(request);
      return Response.json({
        tool: "mayan", action: { fromAmount: route.amount, toAddress: recipient },
        estimate: { toAmount: String(output), toAmountMin: String(output) },
        transactionRequest: { to: lifi.tx.to, data },
      });
    };
    const quotes = await fetchBridgeQuotes(deliveryConfig, delivery, fetchImpl);
    assert.deepEqual(quotes.map((q) => [q.provider, q.executable, q.feeUsd]), [["lifi", true, 0]]);
    const run = harness({ config: deliveryConfig });
    run.deps.firm = (provider, item) => firmBridgeCall(deliveryConfig, provider, item, fetchImpl);
    const result = await executeBridge(run.deps, { ...order(), route: delivery });
    assert.equal(result.status, "signed", JSON.stringify(result));
    assert.equal(requests.length, 2);
    for (const url of requests) {
      assert.equal(url.searchParams.get("allowBridges"), "mayan");
      assert.equal(url.searchParams.get("allowExchanges"), symbol === "USDC" ? null : "none");
      assert.equal(url.searchParams.get("toAddress"), recipient);
      assert.equal(url.searchParams.get("toToken"), symbol === "SOL" ? "1".repeat(32) : buy.address);
    }
    assert.deepEqual(run.simulated, [2]);
    assert.equal(parseTransaction(run.raw[1]!).data, data.toLowerCase());
    assert.deepEqual(run.sent, []);
  }
});

test("Mayan refuses altered terms, missing prices and below-floor delivery before approval or reservation", async () => {
  const buy = { symbol: "SOL", ...BRIDGE_TOKENS.SOL[SOLANA_CHAIN_ID] };
  const delivery = { ...route, buy, destination: { chainKey: "solana", address: solRecipient }, buyPriceUsd: 1 };
  const terms = { owner: OWN, recipient: solRecipient, destination: SOLANA_CHAIN_ID, amount: BigInt(route.amount), output: BigInt(route.amount) * 1000n };
  for (const change of [{ refund: ATTACKER }, { recipient: bs58.encode(new Uint8Array(32).fill(24)) }, { wormholeId: 2 }, { output: 10n }, { inputAmount: 1n }, {}]) {
    const data = mayanCall({ ...terms, ...change });
    const run = harness({ config: deliveryConfig, call: { to: lifi.tx.to, data, gas: null, value: 0n } });
    const item = Object.keys(change).length ? delivery : { ...delivery, buyPriceUsd: undefined };
    const result = await executeBridge(run.deps, { ...order(), route: item });
    assert.equal(result.status, "skipped");
    assert.deepEqual(run.spend, []);
    assert.deepEqual(run.raw, []);
  }
});

test("Solana USDC screening requires explicit evidence of no transfer fee or hook", async () => {
  const contract = BRIDGE_TOKENS.USDC[SOLANA_CHAIN_ID].address;
  const authority = { authority: [], status: "0" };
  const row = { trusted_token: 1, non_transferable: "0", transfer_fee: {}, transfer_hook: [], transfer_fee_upgradable: authority, transfer_hook_upgradable: authority };
  for (const change of [{ transfer_fee: undefined }, { transfer_fee: { fee: 1 } }, { transfer_hook: ["hook"] }, {}]) {
    const verdict = await screenToken({ ...config, screening: true, live: true }, { chainKey: "solana", chain: { kind: "solana" }, contract },
      async () => Response.json({ code: 1, result: { [contract]: { ...row, ...change } } }));
    assert.equal(verdict, Object.keys(change).length ? "deny" : "allow");
  }
});

test("an estimate or unverified deposit cannot displace a bound bridge during execution", async () => {
  for (const invalid of [undefined, { to: ATTACKER, data: across.tx.data }]) {
    const quotes = await fetchBridgeQuotes(config, route, async (input) => {
      const host = new URL(String(input)).host;
      if (host === "li.quest") return Response.json({
        action: { fromAmount: route.amount, toAddress: OWN }, estimate: { toAmount: route.amount },
        transactionRequest: { to: lifi.tx.to, data: lifi.tx.data },
      });
      if (host === "app.across.to") return Response.json({ inputAmount: route.amount, expectedOutputAmount: route.amount, fees: {}, swapTx: invalid });
      return Response.json({});
    });
    assert.deepEqual(quotes.map((quote) => [quote.provider, quote.executable]), [["lifi", true], ["across", false]]);
  }
});

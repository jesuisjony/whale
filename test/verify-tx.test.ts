import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { secp256k1 } from "@noble/curves/secp256k1";
import { p2wpkh } from "@scure/btc-signer";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";
import type { Hex } from "viem";
import { BTC_PARAMS } from "../src/bitcoin/wallet.js";
import { verifyTxArgs } from "../src/cli.js";
import { loadEnvConfig } from "../src/config.js";
import { spotOutcome } from "../src/spot-outcome.js";
import { createHandler } from "../src/mcp-server.js";
import {
  parseVerifyTx,
  verifyTx,
  type EvmVerifyReader,
  type SolanaVerifyReader,
  type VerifyTxReaders,
} from "../src/verify-tx.js";

const WALLET_EVM = "0x1111111111111111111111111111111111111111";
const OTHER_EVM = "0x2222222222222222222222222222222222222222";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const EVM_HASH = `0x${"ab".repeat(32)}` as Hex;
const SOL_SIG = bs58.encode(new Uint8Array(64).fill(7));
const SOL_WALLET = Keypair.fromSeed(new Uint8Array(32).fill(9)).publicKey.toBase58();
const SOL_OTHER = Keypair.fromSeed(new Uint8Array(32).fill(10)).publicKey.toBase58();
const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BTC_TXID = "cd".repeat(32);
const BTC_WALLET = p2wpkh(secp256k1.getPublicKey(new Uint8Array(32).fill(5), true), BTC_PARAMS.regtest).address!;
const BTC_DEST = p2wpkh(secp256k1.getPublicKey(new Uint8Array(32).fill(6), true), BTC_PARAMS.regtest).address!;

const localTx = { chainKey: "base", txHash: EVM_HASH, from: WALLET_EVM, to: OTHER_EVM, value: "0" };

function topicAddress(address: string): string {
  return `0x${address.toLowerCase().slice(2).padStart(64, "0")}`;
}

function uint256Word(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function runVerify(raw: unknown, env: NodeJS.ProcessEnv = {}, readers: VerifyTxReaders = {}, fetchImpl: typeof fetch = fetch) {
  return verifyTx(loadEnvConfig(env), env, parseVerifyTx(raw), fetchImpl, readers);
}

test("a fake EVM receipt returns confirmed with the native and ERC-20 balance changes", async () => {
  const reader: EvmVerifyReader = {
    receipt: async () => ({
      status: "success",
      blockNumber: 100n,
      from: WALLET_EVM,
      to: OTHER_EVM,
      gasUsed: 21_000n,
      effectiveGasPrice: 1_000_000_000n,
      l1Fee: 500_000_000_000n,
      logs: [
        {
          address: BASE_USDC,
          topics: [TRANSFER_TOPIC, topicAddress(OTHER_EVM), topicAddress(WALLET_EVM)],
          data: uint256Word(2_500_000n),
        },
      ],
    }),
    transaction: async () => ({
      from: WALLET_EVM,
      to: OTHER_EVM,
      value: 1_000_000_000_000_000n,
      blockNumber: 100n,
    }),
    blockNumber: async () => 104n,
  };
  const result = await runVerify(
    { chainKey: "base", tx: EVM_HASH },
    { TURNKEY_EVM_ADDRESS: WALLET_EVM },
    { evm: () => reader },
  );
  const outcome = await spotOutcome({ ...localTx, outcome: "landed" }, async (request) => {
    assert.deepEqual(request, { chainKey: "base", tx: EVM_HASH, address: WALLET_EVM });
    return result;
  });
  assert.deepEqual(outcome, result.outcome);
  assert.deepEqual(result, {
    outcome: {
      chainKey: "base",
      tx: EVM_HASH,
      state: "confirmed",
      delta: { nativeChange: result.nativeChange, tokenChanges: result.tokenChanges },
    },
    kind: "verify_tx",
    chainKey: "base",
    tx: EVM_HASH,
    status: "confirmed",
    wallet: WALLET_EVM,
    block: 100,
    slot: null,
    confirmations: 5,
    nativeChange: {
      symbol: "ETH",
      address: null,
      decimals: 18,
      delta: "-1021500000000000",
      formatted: "-0.0010215",
    },
    tokenChanges: [
      {
        symbol: "USDC",
        address: BASE_USDC,
        decimals: 6,
        delta: "2500000",
        formatted: "2.5",
      },
    ],
    note: null,
  });
});

test("a reverted EVM receipt returns failed with only gas spent and no token changes", async () => {
  const reader: EvmVerifyReader = {
    receipt: async () => ({
      status: "reverted",
      blockNumber: 200n,
      from: WALLET_EVM,
      to: OTHER_EVM,
      gasUsed: 50_000n,
      effectiveGasPrice: 2_000_000_000n,
      logs: [],
    }),
    transaction: async () => ({
      from: WALLET_EVM,
      to: OTHER_EVM,
      value: 5_000_000_000_000_000n,
      blockNumber: 200n,
    }),
    blockNumber: async () => 200n,
  };
  const result = await runVerify(
    { chainKey: "base", tx: EVM_HASH },
    { TURNKEY_EVM_ADDRESS: WALLET_EVM },
    { evm: () => reader },
  );
  assert.equal(result.status, "failed");
  assert.deepEqual(result.outcome, { chainKey: "base", tx: EVM_HASH, state: "reverted" });
  assert.equal(result.block, 200);
  assert.equal(result.confirmations, 1);
  assert.deepEqual(result.nativeChange, {
    symbol: "ETH",
    address: null,
    decimals: 18,
    delta: "-100000000000000",
    formatted: "-0.0001",
  });
  assert.deepEqual(result.tokenChanges, []);
  assert.match(result.note ?? "", /reverted/);
});

test("an EVM hash with no receipt returns pending when in mempool and not_found when unknown", async () => {
  const pending = await runVerify(
    { chainKey: "base", tx: EVM_HASH },
    { TURNKEY_EVM_ADDRESS: WALLET_EVM },
    {
      evm: () => ({
        receipt: async () => null,
        transaction: async () => ({ from: WALLET_EVM, to: OTHER_EVM, value: 1n, blockNumber: null }),
        blockNumber: async () => 300n,
      }),
    },
  );
  assert.equal(pending.status, "pending");
  assert.deepEqual(pending.outcome, { chainKey: "base", tx: EVM_HASH, state: "delayed" });
  assert.equal(pending.confirmations, 0);
  assert.equal(pending.block, null);

  const missing = await runVerify(
    { chainKey: "base", tx: EVM_HASH },
    { TURNKEY_EVM_ADDRESS: WALLET_EVM },
    {
      evm: () => ({
        receipt: async () => null,
        transaction: async () => null,
        blockNumber: async () => 300n,
      }),
    },
  );
  assert.equal(missing.status, "not_found");
  assert.deepEqual(missing.outcome, { chainKey: "base", tx: EVM_HASH, state: "delayed" });
  assert.equal(missing.block, null);
  assert.equal(missing.confirmations, null);
  assert.match(missing.note ?? "", /pending or was dropped/);
});

test("a Solana signature status returns confirmed with native SOL and SPL token balance changes", async () => {
  const reader: SolanaVerifyReader = {
    status: async () => ({ slot: 310_000_000, confirmations: 12, err: null, confirmationStatus: "confirmed" }),
    transaction: async () => ({
      slot: 310_000_000,
      meta: {
        err: null,
        fee: 5_000,
        preBalances: [2_000_000_000, 1_000_000],
        postBalances: [1_999_995_000, 1_000_000],
        preTokenBalances: [
          { mint: SOL_USDC, owner: SOL_WALLET, uiTokenAmount: { amount: "10000000", decimals: 6 } },
          { mint: SOL_USDC, owner: SOL_OTHER, uiTokenAmount: { amount: "5000000", decimals: 6 } },
        ],
        postTokenBalances: [
          { mint: SOL_USDC, owner: SOL_WALLET, uiTokenAmount: { amount: "14500000", decimals: 6 } },
          { mint: SOL_USDC, owner: SOL_OTHER, uiTokenAmount: { amount: "500000", decimals: 6 } },
        ],
      },
      transaction: {
        message: { staticAccountKeys: [SOL_WALLET, SOL_OTHER] },
      },
    }),
  };
  const result = await runVerify(
    { chainKey: "solana", tx: SOL_SIG },
    { TURNKEY_SOLANA_ADDRESS: SOL_WALLET },
    { solana: () => reader },
  );
  assert.deepEqual(result, {
    outcome: {
      chainKey: "solana",
      tx: SOL_SIG,
      state: "confirmed",
      delta: { nativeChange: result.nativeChange, tokenChanges: result.tokenChanges },
    },
    kind: "verify_tx",
    chainKey: "solana",
    tx: SOL_SIG,
    status: "confirmed",
    wallet: SOL_WALLET,
    block: null,
    slot: 310_000_000,
    confirmations: 12,
    nativeChange: {
      symbol: "SOL",
      address: null,
      decimals: 9,
      delta: "-5000",
      formatted: "-0.000005",
    },
    tokenChanges: [
      {
        symbol: "USDC",
        address: SOL_USDC,
        decimals: 6,
        delta: "4500000",
        formatted: "4.5",
      },
    ],
    note: null,
  });
});

test("Solana failed and unknown signatures return failed and not_found", async () => {
  const failed = await runVerify(
    { chainKey: "solana", tx: SOL_SIG },
    { TURNKEY_SOLANA_ADDRESS: SOL_WALLET },
    {
      solana: () => ({
        status: async () => ({ slot: 310_000_001, confirmations: 4, err: { InstructionError: [0, "Custom"] }, confirmationStatus: "confirmed" }),
        transaction: async () => ({
          meta: { err: { InstructionError: [0, "Custom"] }, fee: 5_000, preBalances: [1_000_000], postBalances: [995_000] },
          transaction: { message: { accountKeys: [SOL_WALLET] } },
        }),
      }),
    },
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.nativeChange?.delta, "-5000");
  assert.deepEqual(failed.tokenChanges, []);

  const missing = await runVerify(
    { chainKey: "solana", tx: SOL_SIG },
    { TURNKEY_SOLANA_ADDRESS: SOL_WALLET },
    {
      solana: () => ({
        status: async () => null,
        transaction: async () => null,
      }),
    },
  );
  assert.equal(missing.status, "not_found");
  assert.match(missing.note ?? "", /pending or was dropped/);

  const finalized = await runVerify(
    { chainKey: "solana", tx: SOL_SIG },
    { TURNKEY_SOLANA_ADDRESS: SOL_WALLET },
    {
      solana: () => ({
        status: async () => ({ slot: 310_000_002, confirmations: null, err: null, confirmationStatus: "finalized" }),
        transaction: async () => ({
          meta: { err: null, fee: 5_000, preBalances: [1_000_000], postBalances: [995_000] },
          transaction: { message: { accountKeys: [SOL_WALLET] } },
        }),
      }),
    },
  );
  assert.equal(finalized.status, "confirmed");
  assert.equal(finalized.confirmations, 32);

  const processedErr = await runVerify(
    { chainKey: "solana", tx: SOL_SIG },
    { TURNKEY_SOLANA_ADDRESS: SOL_WALLET },
    {
      solana: () => ({
        status: async () => ({ slot: 310_000_003, confirmations: 0, err: { InstructionError: [0, "Custom"] }, confirmationStatus: "processed" }),
        transaction: async () => null,
      }),
    },
  );
  assert.equal(processedErr.status, "pending");
});

test("EVM WETH withdrawal updates both ETH and WETH deltas, and a lagging head leaves confirmations null", async () => {
  const baseWeth = "0x4200000000000000000000000000000000000006";
  const withdrawalTopic = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
  const result = await runVerify(
    { chainKey: "base", tx: EVM_HASH },
    { TURNKEY_EVM_ADDRESS: WALLET_EVM },
    {
      evm: () => ({
        receipt: async () => ({
          status: "success",
          blockNumber: 500n,
          from: WALLET_EVM,
          to: baseWeth,
          gasUsed: 30_000n,
          effectiveGasPrice: 1_000_000_000n,
          logs: [{ address: baseWeth, topics: [withdrawalTopic, topicAddress(WALLET_EVM)], data: uint256Word(1_000_000_000_000_000_000n) }],
        }),
        transaction: async () => ({ from: WALLET_EVM, to: baseWeth, value: 0n, blockNumber: 500n }),
        blockNumber: async () => 499n,
      }),
    },
  );
  assert.equal(result.status, "confirmed");
  assert.equal(result.confirmations, null);
  assert.equal(result.nativeChange?.delta, "999970000000000000");
  assert.deepEqual(result.tokenChanges, [{ symbol: "WETH", address: baseWeth, decimals: 18, delta: "-1000000000000000000", formatted: "-1" }]);
});

test("Bitcoin verify_tx reads Esplora over GET only and returns confirmed, pending, and not_found", async () => {
  const calls: { method: string; path: string }[] = [];
  let mode: "confirmed" | "pending" | "missing" = "confirmed";
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? "GET", path: url.pathname });
    if (url.pathname === `/tx/${BTC_TXID}`) {
      if (mode === "missing") return new Response("not found", { status: 404 });
      return Response.json({
        txid: BTC_TXID,
        vin: [{ prevout: { scriptpubkey_address: BTC_WALLET, value: 100_000 } }],
        vout: [
          { scriptpubkey_address: BTC_DEST, value: 25_000 },
          { scriptpubkey_address: BTC_WALLET, value: 74_500 },
        ],
        status: mode === "confirmed" ? { confirmed: true, block_height: 850_000 } : { confirmed: false },
      });
    }
    if (url.pathname === "/blocks/tip/height") return new Response("850005", { status: 200 });
    return new Response("unexpected", { status: 500 });
  };
  const env = { BITCOIN_NETWORK: "regtest", BITCOIN_ESPLORA_URL: "http://esplora.local" };
  const confirmed = await runVerify({ chainKey: "bitcoin", tx: BTC_TXID, address: BTC_WALLET }, env, {}, fetchImpl);
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.block, 850_000);
  assert.equal(confirmed.confirmations, 6);
  assert.deepEqual(confirmed.nativeChange, { symbol: "BTC", address: null, decimals: 8, delta: "-25500", formatted: "-0.000255" });
  assert.deepEqual(confirmed.tokenChanges, []);

  mode = "pending";
  const pending = await runVerify({ chainKey: "bitcoin", tx: BTC_TXID, address: BTC_WALLET }, env, {}, fetchImpl);
  assert.equal(pending.status, "pending");
  assert.equal(pending.confirmations, 0);

  mode = "missing";
  const missing = await runVerify({ chainKey: "bitcoin", tx: BTC_TXID, address: BTC_WALLET }, env, {}, fetchImpl);
  assert.equal(missing.status, "not_found");
  assert.match(missing.note ?? "", /pending or was dropped/);
  assert.ok(calls.every((call) => call.method === "GET"));

  mode = "confirmed";
  const upper = await runVerify({ chainKey: "bitcoin", tx: BTC_TXID, address: BTC_WALLET.toUpperCase() }, env, {}, fetchImpl);
  assert.equal(upper.nativeChange?.delta, "-25500");

  const omittedPrevout = await runVerify(
    { chainKey: "bitcoin", tx: BTC_TXID, address: BTC_WALLET },
    env,
    {},
    async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/tx/${BTC_TXID}`) {
        return Response.json({
          txid: BTC_TXID,
          vin: [{ prevout: null }],
          vout: [{ scriptpubkey_address: BTC_WALLET, value: 74_500 }],
          status: { confirmed: true, block_height: 850_000 },
        });
      }
      return new Response("down", { status: 503 });
    },
  );
  assert.equal(omittedPrevout.status, "confirmed");
  assert.equal(omittedPrevout.confirmations, null);
  assert.equal(omittedPrevout.nativeChange, null);
  assert.match(omittedPrevout.note ?? "", /prevout/);
});

test("RPC errors are bounded to 200 characters and never leak secrets", async () => {
  const secret = "secret-rpc-key-0123456789abcdef";
  const huge = `${"x".repeat(500)} ${secret}`;
  await assert.rejects(
    runVerify(
      { chainKey: "base", tx: EVM_HASH },
      { RPC_URL_8453: `https://rpc.example/${secret}` },
      {
        evm: () => ({
          receipt: async () => {
            throw new Error(huge);
          },
          transaction: async () => null,
          blockNumber: async () => 1n,
        }),
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.length > 0 && error.message.length <= 200, error.message);
      assert.equal(error.message.includes(secret), false, error.message);
      return true;
    },
  );
});

test("the verify_tx MCP tool returns verification results and rejects bad input", async () => {
  const handle = createHandler({
    executorUrl: "http://executor",
    executorAuthToken: null,
    env: { TURNKEY_EVM_ADDRESS: WALLET_EVM },
    verifyTxReaders: {
      evm: () => ({
        receipt: async () => null,
        transaction: async () => null,
        blockNumber: async () => 1n,
      }),
    },
  });
  const call = async (args: Record<string, unknown>) => {
    const reply = (await handle({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "verify_tx", arguments: args } })) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    return reply.result;
  };
  const ok = await call({ chainKey: "base", tx: EVM_HASH });
  assert.equal(ok.isError, undefined);
  const parsed = JSON.parse(ok.content[0]?.text ?? "") as Awaited<ReturnType<typeof verifyTx>>;
  assert.equal(parsed.status, "not_found");
  assert.deepEqual(parsed.outcome, { chainKey: "base", tx: EVM_HASH, state: "delayed" });

  const bad = await call({ chainKey: "base", tx: "0x1234" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0]?.text ?? "", /32-byte transaction hash/);
});

test("local send outcomes omit deltas until a receipt confirms execution", async () => {
  let reads = 0;
  const unavailable = async () => {
    reads++;
    throw new Error("RPC unavailable");
  };
  for (const [outcome, state] of [["signed", "held"], ["pending", "submitted"], ["expired", "delayed"], ["reverted", "reverted"]] as const) {
    assert.deepEqual(await spotOutcome({ ...localTx, outcome }, unavailable), { chainKey: "base", tx: EVM_HASH, state });
  }
  assert.equal(reads, 0);
  assert.deepEqual(await spotOutcome({ ...localTx, outcome: "landed" }, unavailable), { chainKey: "base", tx: EVM_HASH, state: "delayed" });
  assert.equal(reads, 1);
});

test("a fresh CLI process reconciles a submitted transaction by ID using only reads", async () => {
  const submitted = await spotOutcome({ ...localTx, outcome: "pending" }, async () => assert.fail("unexpected verification"));
  const parsed = parseVerifyTx(verifyTxArgs(["--chain", "base", "--tx", EVM_HASH, "--address", WALLET_EVM]));
  assert.equal(parsed.chainKey, "base");
  assert.equal(parsed.tx, EVM_HASH);
  assert.equal(parsed.address, WALLET_EVM);

  const methods: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const rpc = JSON.parse(body) as { id: number; method: string };
      methods.push(rpc.method);
      let result: unknown = null;
      if (rpc.method === "eth_chainId") result = "0x2105";
      else if (rpc.method === "eth_blockNumber") result = "0x66";
      else if (rpc.method === "eth_getTransactionReceipt") {
        result = {
          transactionHash: EVM_HASH,
          transactionIndex: "0x0",
          blockHash: `0x${"11".repeat(32)}`,
          blockNumber: "0x64",
          from: WALLET_EVM,
          to: OTHER_EVM,
          cumulativeGasUsed: "0x5208",
          gasUsed: "0x5208",
          effectiveGasPrice: "0x3b9aca00",
          contractAddress: null,
          logs: [],
          logsBloom: `0x${"00".repeat(256)}`,
          status: "0x1",
          type: "0x2",
        };
      } else if (rpc.method === "eth_getTransactionByHash") {
        result = {
          hash: EVM_HASH,
          nonce: "0x1",
          blockHash: `0x${"11".repeat(32)}`,
          blockNumber: "0x64",
          transactionIndex: "0x0",
          from: WALLET_EVM,
          to: OTHER_EVM,
          value: "0x38d7ea4c68000",
          gas: "0x5208",
          gasPrice: "0x3b9aca00",
          input: "0x",
          type: "0x2",
        };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const rpcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  try {
    const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        [cli, "verify-tx", "--chain", submitted.chainKey, "--tx", submitted.tx],
        { env: { PATH: process.env.PATH, RPC_URL_8453: rpcUrl, TURNKEY_EVM_ADDRESS: WALLET_EVM } },
        (error, out) => (error ? reject(error) : resolve({ stdout: out })),
      );
    });
    const printed = JSON.parse(stdout) as Awaited<ReturnType<typeof verifyTx>>;
    assert.deepEqual(printed.outcome, {
      chainKey: "base",
      tx: EVM_HASH,
      state: "confirmed",
      delta: { nativeChange: printed.nativeChange, tokenChanges: [] },
    });
    assert.equal(printed.status, "confirmed");
    assert.equal(printed.block, 100);
    assert.equal(printed.confirmations, 3);
    assert.equal(printed.nativeChange?.delta, "-1021000000000000");
    assert.ok(methods.every((method) => ["eth_chainId", "eth_getTransactionReceipt", "eth_blockNumber", "eth_getTransactionByHash"].includes(method)));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

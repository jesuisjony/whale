import assert from "node:assert/strict";
import test from "node:test";
import { ComputeBudgetProgram, Keypair, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Hex } from "viem";
import { CHAINS } from "../src/chains.js";
import { BITCOIN_KEY } from "../src/bitcoin/wallet.js";
import { loadConfig, publicConfig } from "../src/config.js";
import type { HyperliquidAction } from "../src/hyperliquid.js";
import { withPolicy, type TransactionSigner } from "../src/managed-signer.js";
import { CHAIN_PQ, SCHEMES, SignatureSchemeUnavailable } from "../src/signature-schemes.js";

const RESERVED = {
  solana: ["falcon512", "mldsa44", "slhdsa128s", "winternitz"],
  evm: ["erc4337-mldsa44", "eip7702-pq"],
  bitcoin: ["p2mr", "shrincs"],
};
const OWNER = "0x2222222222222222222222222222222222222222";
const payer = Keypair.generate().publicKey;

function recordingSigner(calls: string[]): TransactionSigner {
  return {
    backend: "keystore",
    evmAddress: () => OWNER,
    solanaAddress: () => payer.toBase58(),
    async signEvm() {
      calls.push("evm");
      return "0x";
    },
    async signSolana(serialized) {
      calls.push("solana");
      return serialized;
    },
    async signHyperliquid() {
      calls.push("hyperliquid");
      return { r: "0x01", s: "0x02", v: 27 };
    },
    async signHyperliquidWithdraw() {
      calls.push("hyperliquid-withdraw");
      return { r: "0x01", s: "0x02", v: 27 };
    },
  };
}

const solanaTx = new VersionedTransaction(
  new TransactionMessage({
    payerKey: payer,
    recentBlockhash: "11111111111111111111111111111111",
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 })],
  }).compileToV0Message(),
).serialize();

const evmWithdraw = { chainId: 137, to: OWNER as Hex, data: "0x" as Hex, value: 1n, gas: 21_000n, nonce: 0, maxFeePerGas: 100n * 10n ** 9n, maxPriorityFeePerGas: 30n * 10n ** 9n, purpose: "withdraw" as const };
const cancel = { type: "cancel", cancels: [] } as unknown as HyperliquidAction;
const withdraw = { type: "withdraw3", hyperliquidChain: "Mainnet", signatureChainId: "0x66eee", destination: OWNER, amount: "1", time: 1 } as const;

const unavailable = (family: string, scheme: string) => (error: unknown) => error instanceof SignatureSchemeUnavailable && error.family === family && error.scheme === scheme;

test("with WHALE_PQ_SCHEME unset every family signs with its classical scheme and status lists every reserved one", async () => {
  const config = loadConfig({ OWNER_WITHDRAW_ADDRESSES: OWNER });
  const readiness = publicConfig(config).pqReadiness as ReturnType<typeof import("../src/signature-schemes.js").pqReadiness>;
  assert.deepEqual(readiness.families, {
    solana: { scheme: "ed25519", implemented: ["ed25519"], reserved: RESERVED.solana },
    evm: { scheme: "secp256k1", implemented: ["secp256k1"], reserved: RESERVED.evm },
    bitcoin: { scheme: "p2wpkh", implemented: ["p2wpkh"], reserved: RESERVED.bitcoin },
  });
  assert.equal(readiness.recoveryKeyRegistration, "pending");
  assert.deepEqual(readiness.chains.find((chain) => chain.chainKey === "base"), { chainKey: "base", family: "evm", scheme: "secp256k1", live: "none", planned: "Everest Base Transactions (secp256k1 only), a 2027 priority", issue: 232 });
  const calls: string[] = [];
  const signer = withPolicy(recordingSigner(calls), config);
  await signer.signSolana(solanaTx);
  await signer.signEvm(evmWithdraw);
  assert.deepEqual(calls, ["solana", "evm"]);
});

test("an unknown id, or two schemes for one family, fails config load", () => {
  for (const raw of ["rsa", "ED25519", " ed25519", "toString", "falcon512,mldsa44", "p2mr,shrincs", "falcon512, p2mr"]) {
    assert.throws(() => loadConfig({ WHALE_PQ_SCHEME: raw }), /WHALE_PQ_SCHEME/, raw);
  }
});

test("a reserved solana scheme refuses solana signing without reaching the ed25519 signer, and leaves EVM alone", async () => {
  for (const scheme of RESERVED.solana) {
    const config = loadConfig({ WHALE_PQ_SCHEME: scheme, OWNER_WITHDRAW_ADDRESSES: OWNER });
    const calls: string[] = [];
    const signer = withPolicy(recordingSigner(calls), config);
    await assert.rejects(signer.signSolana(solanaTx), unavailable("solana", scheme), scheme);
    await signer.signEvm(evmWithdraw);
    assert.deepEqual(calls, ["evm"], scheme);
  }
});

test("a reserved EVM scheme refuses EVM and HyperCore signing without reaching the secp256k1 signer, and leaves Solana alone", async () => {
  for (const scheme of RESERVED.evm) {
    const config = loadConfig({ WHALE_PQ_SCHEME: scheme, OWNER_WITHDRAW_ADDRESSES: OWNER });
    const calls: string[] = [];
    const signer = withPolicy(recordingSigner(calls), config);
    await assert.rejects(signer.signEvm(evmWithdraw), unavailable("evm", scheme), scheme);
    await assert.rejects(signer.signHyperliquid(cancel, 1, true), unavailable("evm", scheme), scheme);
    await assert.rejects(signer.signHyperliquidWithdraw?.(withdraw) ?? Promise.resolve(), unavailable("evm", scheme), scheme);
    assert.throws(() => signer.checkHyperliquid?.(cancel), unavailable("evm", scheme), scheme);
    await signer.signSolana(solanaTx);
    assert.deepEqual(calls, ["solana"], scheme);
  }
});

test("one reserved scheme per family can be set together, and status reports each", () => {
  const config = loadConfig({ WHALE_PQ_SCHEME: "falcon512,eip7702-pq,p2mr" });
  const readiness = publicConfig(config).pqReadiness as { families: Record<string, { scheme: string }>; chains: { chainKey: string; scheme: string }[] };
  assert.deepEqual(Object.fromEntries(Object.entries(readiness.families).map(([family, entry]) => [family, entry.scheme])), { solana: "falcon512", evm: "eip7702-pq", bitcoin: "p2mr" });
  assert.equal(readiness.chains.find((chain) => chain.chainKey === "hypercore")?.scheme, "eip7702-pq");
});

test("the chain table covers every chain Whale supports, in the family that signs it, with one tracking issue each", () => {
  const familyOf = { evm: "evm", hypercore: "evm", solana: "solana" } as const;
  const expected = Object.fromEntries([...CHAINS.map((chain) => [chain.key, familyOf[chain.chain.kind]]), [BITCOIN_KEY, "bitcoin"]]);
  assert.deepEqual(Object.fromEntries(Object.entries(CHAIN_PQ).map(([key, chain]) => [key, chain.family])), expected);
  assert.deepEqual([...new Set(Object.values(CHAIN_PQ).map((chain) => chain.issue))].sort(), Array.from({ length: 14 }, (_, index) => 230 + index));
  const ids = Object.values(SCHEMES).flatMap((family) => Object.keys(family));
  assert.equal(new Set(ids).size, ids.length, "a scheme id names one family");
});

test("every open PQ tracker has registry coverage and Blast remains historical", () => {
  const issues = new Set<number>(Object.values(CHAIN_PQ).map(row => row.issue));
  for (const issue of [230, 231, 232, 233, 234, 235, 236, 237, 239, 240, 241, 242, 243]) {
    assert.ok(issues.has(issue), String(issue));
  }
  assert.equal(CHAIN_PQ.blast.issue, 238);
});

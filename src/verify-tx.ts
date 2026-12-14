import type { Hex } from "viem";
import { z } from "zod";
import { readEsploraTxDetail } from "./bitcoin/esplora.js";
import { BITCOIN_KEY, bitcoinWallet, destinationScript } from "./bitcoin/wallet.js";
import { chainByKey, type ChainSpec } from "./chains.js";
import { configSecrets, type AppConfig } from "./config.js";
import { verifiedOutcome, type SpotOutcome } from "./spot-outcome.js";
import { redactError } from "./redact.js";
import { rpcReason } from "./rpc-reason.js";
import { keystorePublic } from "./whale-signer.js";
import { defaultEvmReader, defaultSolanaReader, verifyBitcoin, verifyEvm, verifySolana } from "./verify-tx/chains.js";
import { verifyTxRequestSchema, type VerifyTxReaders, type VerifyTxRequest, type VerifyTxResult } from "./verify-tx/types.js";

export * from "./verify-tx/types.js";

const MAX_ERROR_CHARS = 200;

function boundedError(error: unknown, secrets: readonly string[]): Error {
  const safe = redactError(new Error(rpcReason(error)), secrets);
  return new Error(safe.slice(0, MAX_ERROR_CHARS));
}

function resolveWallet(config: AppConfig, env: NodeJS.ProcessEnv, request: VerifyTxRequest): string | null {
  if (request.address) {
    if (request.chainKey === BITCOIN_KEY && config.bitcoin && !destinationScript(request.address, config.bitcoin.network)) {
      throw new Error(`address: is not a valid ${config.bitcoin.network} bitcoin address`);
    }
    return request.address;
  }
  const keystore = env.WHALE_SIGNER_KEYSTORE?.trim();
  const keys = keystore ? keystorePublic(keystore) : null;
  if (request.chainKey === BITCOIN_KEY) {
    if (!config.bitcoin || !keys?.bitcoinPublicKey) return null;
    return bitcoinWallet(keys.bitcoinPublicKey, keys.evmAddress, config.bitcoin.network).address;
  }
  const spec = chainByKey(request.chainKey);
  if (spec?.chain.kind === "evm") return keys?.evmAddress ?? (env.TURNKEY_EVM_ADDRESS?.trim() || null);
  if (spec?.chain.kind === "solana") return keys?.solanaAddress ?? (env.TURNKEY_SOLANA_ADDRESS?.trim() || null);
  return null;
}

export async function verifyTx(
  config: AppConfig,
  env: NodeJS.ProcessEnv,
  request: VerifyTxRequest,
  fetchImpl: typeof fetch = fetch,
  readers: VerifyTxReaders = {},
): Promise<VerifyTxResult & { outcome: SpotOutcome }> {
  const result = await readTx(config, env, request, fetchImpl, readers);
  return { ...result, outcome: verifiedOutcome(result) };
}

async function readTx(
  config: AppConfig,
  env: NodeJS.ProcessEnv,
  request: VerifyTxRequest,
  fetchImpl: typeof fetch,
  readers: VerifyTxReaders,
): Promise<VerifyTxResult> {
  const wallet = resolveWallet(config, env, request);
  const secrets = configSecrets(config);
  try {
    if (request.chainKey === BITCOIN_KEY) {
      if (!config.bitcoin) throw new Error("BITCOIN_NETWORK is unset, so Bitcoin is off");
      const reader = readers.bitcoin?.(config.bitcoin.esploraUrl) ?? {
        transaction: (id) => readEsploraTxDetail(config.bitcoin!.esploraUrl, id, fetchImpl),
      };
      return await verifyBitcoin(config.bitcoin.network, request.tx, wallet, reader);
    }
    const spec = chainByKey(request.chainKey);
    if (!spec) throw new Error(`${request.chainKey} is not a known chain`);
    const rpcs = config.rpcUrlsByChainKey[spec.key] ?? [];
    if (spec.chain.kind === "evm") {
      if (rpcs.length === 0 && !readers.evm) throw new Error(`${spec.rpcEnv} is unset`);
      const evmSpec = spec as ChainSpec & { chain: { kind: "evm"; chainId: number } };
      const reader = readers.evm?.(evmSpec.chain.chainId, rpcs) ?? defaultEvmReader(evmSpec.chain.chainId, rpcs);
      return await verifyEvm(evmSpec, request.tx as Hex, wallet, reader);
    }
    if (spec.chain.kind === "solana") {
      if (rpcs.length === 0 && !readers.solana) throw new Error("SOLANA_RPC_URL is unset");
      const reader = readers.solana?.(rpcs) ?? defaultSolanaReader(rpcs);
      return await verifySolana(request.tx, wallet, reader);
    }
    throw new Error(`${request.chainKey} does not support verify_tx`);
  } catch (error) {
    if (error instanceof Error && (error.message.endsWith("is unset") || error.message === "BITCOIN_NETWORK is unset, so Bitcoin is off")) throw error;
    throw boundedError(error, secrets);
  }
}

export const VERIFY_TX_TOOL = {
  name: "verify_tx",
  description:
    "Verify a transaction hash or signature on-chain through the configured RPCs (EVM receipt and status, Solana signature status, Bitcoin through the Esplora indexer). Returns status (confirmed, failed, pending, or not_found), the block or slot, confirmations, and the wallet's balance change for the native asset and each token the transaction touched when it can be derived from the receipt or pre/post token balances. not_found is not failed: it means the transaction may still be pending or was dropped. For reconciliation, outcome.state is confirmed, reverted, or delayed. Only confirmed outcomes include outcome.delta. Optional address overrides the configured wallet address for deriving balance changes. It only reads: it signs nothing, sends nothing, and moves no money.",
  inputSchema: z.toJSONSchema(verifyTxRequestSchema, { io: "input" }),
} as const;

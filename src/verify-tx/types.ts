import bs58 from "bs58";
import type { Hex } from "viem";
import { z } from "zod";
import { addressFitsChain } from "../balances.js";
import type { EsploraTxDetail } from "../bitcoin/esplora.js";
import { BITCOIN_KEY } from "../bitcoin/wallet.js";
import { CHAINS, chainByKey } from "../chains.js";
import { parseRequest } from "../schemas.js";

export type VerifyTxStatus = "confirmed" | "failed" | "pending" | "not_found";

export type BalanceChange = {
  symbol: string | null;
  address: string | null;
  decimals: number | null;
  delta: string;
  formatted: string | null;
};

export type VerifyTxResult = {
  kind: "verify_tx";
  chainKey: string;
  tx: string;
  status: VerifyTxStatus;
  wallet: string | null;
  block: number | null;
  slot: number | null;
  confirmations: number | null;
  nativeChange: BalanceChange | null;
  tokenChanges: BalanceChange[];
  note: string | null;
};

export type EvmReceiptLog = {
  address: string;
  topics: readonly string[];
  data: string;
};

export type EvmVerifyReceipt = {
  status: "success" | "reverted";
  blockNumber: bigint;
  from: string;
  to: string | null;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  l1Fee?: bigint | Hex;
  logs: readonly EvmReceiptLog[];
};

export type EvmVerifyTransaction = {
  from: string;
  to: string | null;
  value: bigint;
  blockNumber: bigint | null;
};

export type EvmVerifyReader = {
  receipt(hash: Hex): Promise<EvmVerifyReceipt | null>;
  transaction(hash: Hex): Promise<EvmVerifyTransaction | null>;
  blockNumber(): Promise<bigint>;
};

export type SolanaVerifyStatus = {
  slot: number;
  confirmations: number | null;
  err: unknown;
  confirmationStatus?: string | null;
} | null;

export type SolanaVerifyTokenBalance = {
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number };
};

export type SolanaVerifyTransaction = {
  slot?: number;
  meta: {
    err: unknown;
    fee: number;
    preBalances: readonly number[];
    postBalances: readonly number[];
    preTokenBalances?: readonly SolanaVerifyTokenBalance[] | null;
    postTokenBalances?: readonly SolanaVerifyTokenBalance[] | null;
    loadedAddresses?: {
      writable?: ReadonlyArray<string | { toBase58(): string }>;
      readonly?: ReadonlyArray<string | { toBase58(): string }>;
    };
  } | null;
  transaction: {
    message: {
      accountKeys?: ReadonlyArray<string | { toBase58(): string }>;
      staticAccountKeys?: ReadonlyArray<string | { toBase58(): string }>;
      getAccountKeys?(args?: unknown): {
        staticAccountKeys: ReadonlyArray<string | { toBase58(): string }>;
        accountKeysFromLookups?: {
          writable: ReadonlyArray<string | { toBase58(): string }>;
          readonly: ReadonlyArray<string | { toBase58(): string }>;
        };
      };
    };
  };
};

export type SolanaVerifyReader = {
  status(signature: string): Promise<SolanaVerifyStatus>;
  transaction(signature: string): Promise<SolanaVerifyTransaction | null>;
};

export type BitcoinVerifyReader = {
  transaction(txid: string): Promise<{ detail: EsploraTxDetail; tipHeight: number | null } | null>;
};

export type VerifyTxReaders = {
  evm?: (chainId: number, rpcs: readonly string[]) => EvmVerifyReader;
  solana?: (rpcs: readonly string[]) => SolanaVerifyReader;
  bitcoin?: (esploraUrl: string) => BitcoinVerifyReader;
};

export const NOT_FOUND_NOTE = "transaction was not found on-chain; it may still be pending or was dropped";

const EVM_TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const BITCOIN_TXID = /^[0-9a-fA-F]{64}$/;

const SUPPORTED_CHAINS = [
  ...CHAINS.filter((spec) => spec.chain.kind === "evm" || spec.chain.kind === "solana").map((spec) => spec.key),
  BITCOIN_KEY,
];

function isSolanaSignature(value: string): boolean {
  try {
    return bs58.decode(value).length === 64;
  } catch {
    return false;
  }
}

export const verifyTxRequestSchema = z
  .strictObject({
    chainKey: z.string().trim().min(1).max(40),
    tx: z.string().trim().min(1).max(128),
    address: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((value, ctx) => {
    if (!SUPPORTED_CHAINS.includes(value.chainKey)) {
      ctx.addIssue({ code: "custom", path: ["chainKey"], message: `${value.chainKey} does not support verify_tx` });
      return;
    }
    if (value.chainKey === BITCOIN_KEY) {
      if (!BITCOIN_TXID.test(value.tx)) ctx.addIssue({ code: "custom", path: ["tx"], message: "must be a 64-character hex bitcoin txid" });
      return;
    }
    const spec = chainByKey(value.chainKey);
    if (spec?.chain.kind === "evm" && !EVM_TX_HASH.test(value.tx)) {
      ctx.addIssue({ code: "custom", path: ["tx"], message: "must be a 0x-prefixed 32-byte transaction hash" });
    }
    if (spec?.chain.kind === "solana" && !isSolanaSignature(value.tx)) {
      ctx.addIssue({ code: "custom", path: ["tx"], message: "must be a base58-encoded 64-byte Solana signature" });
    }
    if (value.address && !addressFitsChain(value.chainKey, value.address)) {
      ctx.addIssue({ code: "custom", path: ["address"], message: `is not a valid ${value.chainKey} address` });
    }
  })
  .transform((value) => ({
    chainKey: value.chainKey,
    tx: value.chainKey === BITCOIN_KEY ? value.tx.toLowerCase() : value.tx,
    address: value.address ?? null,
  }));

export type VerifyTxRequest = z.output<typeof verifyTxRequestSchema>;

export function parseVerifyTx(raw: unknown): VerifyTxRequest {
  return parseRequest(verifyTxRequestSchema, raw);
}

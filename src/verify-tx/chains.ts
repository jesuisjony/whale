import { TransactionNotFoundError, TransactionReceiptNotFoundError, formatUnits, type Hex } from "viem";
import { BITCOIN_KEY, destinationScript, sameScript, type BitcoinNetwork } from "../bitcoin/wallet.js";
import { onAnyRpc } from "../broadcast/shared.js";
import { QUOTE_ASSETS, addressKey, chainByKey, type ChainSpec } from "../chains.js";
import { evmReadClient, solanaConnection } from "../rpc.js";
import { BRIDGE_TOKENS } from "../signing-policy/bridge-tokens.js";
import {
  NOT_FOUND_NOTE,
  type BalanceChange,
  type BitcoinVerifyReader,
  type EvmReceiptLog,
  type EvmVerifyReader,
  type SolanaVerifyReader,
  type SolanaVerifyTransaction,
  type VerifyTxResult,
  type VerifyTxStatus,
} from "./types.js";

const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WETH_DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL_TOPIC = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const WRAPPED_NATIVE_SYMBOLS = new Set(["WETH", "WMON", "WBNB", "WPOL"]);
const INDEXED_ADDRESS = /^0x0{24}([0-9a-fA-F]{40})$/;
const UINT256_WORD = /^0x[0-9a-fA-F]{64}$/;
const SOLANA_FINALIZED_CONFIRMATIONS = 32;

function formatChange(symbol: string | null, address: string | null, decimals: number | null, delta: bigint): BalanceChange {
  return {
    symbol,
    address,
    decimals,
    delta: delta.toString(),
    formatted: decimals === null ? null : formatUnits(delta, decimals),
  };
}

function knownTokenMeta(chainKey: string, tokenAddress: string): { symbol: string; decimals: number } | null {
  const key = addressKey(chainKey, tokenAddress);
  const direct = QUOTE_ASSETS[chainKey]?.find((asset) => addressKey(chainKey, asset.address) === key);
  if (direct) return { symbol: direct.symbol, decimals: direct.decimals };
  const spec = chainByKey(chainKey);
  if (spec?.chain.kind !== "evm") return null;
  for (const [symbol, byChain] of Object.entries(BRIDGE_TOKENS)) {
    const token = byChain[spec.chain.chainId];
    if (token && addressKey(chainKey, token.address) === key) return { symbol, decimals: token.decimals };
  }
  return null;
}

function parseL1Fee(value: bigint | Hex | undefined): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) return BigInt(value);
  return 0n;
}

export function defaultEvmReader(chainId: number, rpcs: readonly string[]): EvmVerifyReader {
  const clients = rpcs.map((url) => evmReadClient(chainId, [url]));
  return {
    receipt: (hash) =>
      onAnyRpc(clients, async (client) => {
        try {
          const receipt = await client.getTransactionReceipt({ hash });
          return {
            status: receipt.status,
            blockNumber: receipt.blockNumber,
            from: receipt.from,
            to: receipt.to,
            gasUsed: receipt.gasUsed,
            effectiveGasPrice: receipt.effectiveGasPrice,
            l1Fee: (receipt as { l1Fee?: bigint | Hex }).l1Fee,
            logs: receipt.logs.map((log) => ({ address: log.address, topics: log.topics, data: log.data })),
          };
        } catch (error) {
          if (error instanceof TransactionReceiptNotFoundError) return null;
          throw error;
        }
      }),
    transaction: (hash) =>
      onAnyRpc(clients, async (client) => {
        try {
          const tx = await client.getTransaction({ hash });
          return { from: tx.from, to: tx.to, value: tx.value, blockNumber: tx.blockNumber };
        } catch (error) {
          if (error instanceof TransactionNotFoundError) return null;
          throw error;
        }
      }),
    blockNumber: async () => {
      const settled = await Promise.allSettled(clients.map((client) => client.getBlockNumber({ cacheTime: 0 })));
      let best: bigint | null = null;
      for (const result of settled) {
        if (result.status === "fulfilled" && (best === null || result.value > best)) best = result.value;
      }
      if (best !== null) return best;
      const failed = settled.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      throw new Error("no rpc is configured");
    },
  };
}

function solanaStatusRank(status: string | null | undefined): number {
  if (status === "finalized") return 3;
  if (status === "confirmed") return 2;
  if (status === "processed") return 1;
  return 0;
}

export function defaultSolanaReader(rpcs: readonly string[]): SolanaVerifyReader {
  const connections = rpcs.map(solanaConnection);
  return {
    status: async (signature) => {
      const settled = await Promise.allSettled(
        connections.map(async (connection) => {
          const entry = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
          if (!entry) return null;
          return { slot: entry.slot, confirmations: entry.confirmations, err: entry.err, confirmationStatus: entry.confirmationStatus ?? null };
        }),
      );
      let best: { slot: number; confirmations: number | null; err: unknown; confirmationStatus: string | null } | null = null;
      for (const result of settled) {
        if (result.status !== "fulfilled" || result.value === null) continue;
        if (
          best === null ||
          solanaStatusRank(result.value.confirmationStatus) > solanaStatusRank(best.confirmationStatus) ||
          (solanaStatusRank(result.value.confirmationStatus) === solanaStatusRank(best.confirmationStatus) &&
            (result.value.confirmations ?? -1) > (best.confirmations ?? -1))
        ) {
          best = result.value;
        }
      }
      if (best !== null) return best;
      const failed = settled.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      return null;
    },
    transaction: (signature) =>
      onAnyRpc(connections, async (connection) => {
        const tx = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
        return tx as unknown as SolanaVerifyTransaction | null;
      }),
  };
}

function keyString(entry: string | { toBase58(): string }): string {
  return typeof entry === "string" ? entry : entry.toBase58();
}

function solanaAccountKeys(tx: SolanaVerifyTransaction): string[] {
  const message = tx.transaction.message;
  if (typeof message.getAccountKeys === "function") {
    const keys = message.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses });
    return [
      ...keys.staticAccountKeys.map(keyString),
      ...(keys.accountKeysFromLookups?.writable ?? []).map(keyString),
      ...(keys.accountKeysFromLookups?.readonly ?? []).map(keyString),
    ];
  }
  const base = (message.staticAccountKeys ?? message.accountKeys ?? []).map(keyString);
  const writable = (tx.meta?.loadedAddresses?.writable ?? []).map(keyString);
  const readonly = (tx.meta?.loadedAddresses?.readonly ?? []).map(keyString);
  return [...base, ...writable, ...readonly];
}

function evmLogDeltas(chainKey: string, wallet: string, logs: readonly EvmReceiptLog[]): { tokenChanges: BalanceChange[]; wrappedNativeEthDelta: bigint } {
  const target = wallet.toLowerCase();
  const totals = new Map<string, { address: string; delta: bigint }>();
  let wrappedNativeEthDelta = 0n;
  const addToken = (address: string, delta: bigint) => {
    const key = address.toLowerCase();
    const existing = totals.get(key) ?? { address, delta: 0n };
    existing.delta += delta;
    totals.set(key, existing);
  };
  for (const log of logs) {
    const sig = log.topics[0]?.toLowerCase();
    if (!UINT256_WORD.test(log.data)) continue;
    const value = BigInt(log.data);
    if (sig === ERC20_TRANSFER_TOPIC && log.topics.length === 3) {
      const fromMatch = INDEXED_ADDRESS.exec(log.topics[1] ?? "");
      const toMatch = INDEXED_ADDRESS.exec(log.topics[2] ?? "");
      if (!fromMatch || !toMatch) continue;
      const from = `0x${fromMatch[1]!.toLowerCase()}`;
      const to = `0x${toMatch[1]!.toLowerCase()}`;
      if (from === target) addToken(log.address, -value);
      if (to === target) addToken(log.address, value);
      continue;
    }
    const meta = knownTokenMeta(chainKey, log.address);
    if (!meta || !WRAPPED_NATIVE_SYMBOLS.has(meta.symbol) || log.topics.length !== 2) continue;
    const actorMatch = INDEXED_ADDRESS.exec(log.topics[1] ?? "");
    if (!actorMatch) continue;
    const actor = `0x${actorMatch[1]!.toLowerCase()}`;
    if (actor !== target) continue;
    if (sig === WETH_DEPOSIT_TOPIC) addToken(log.address, value);
    if (sig === WETH_WITHDRAWAL_TOPIC) {
      addToken(log.address, -value);
      wrappedNativeEthDelta += value;
    }
  }
  const tokenChanges: BalanceChange[] = [];
  for (const { address, delta } of totals.values()) {
    if (delta === 0n) continue;
    const meta = knownTokenMeta(chainKey, address);
    tokenChanges.push(formatChange(meta?.symbol ?? null, address, meta?.decimals ?? null, delta));
  }
  return { tokenChanges, wrappedNativeEthDelta };
}

function solanaTokenChanges(wallet: string, meta: NonNullable<SolanaVerifyTransaction["meta"]>): BalanceChange[] {
  const pre = new Map<string, { amount: bigint; decimals: number }>();
  const post = new Map<string, { amount: bigint; decimals: number }>();
  const mints: string[] = [];
  const remember = (mint: string) => {
    if (!mints.includes(mint)) mints.push(mint);
  };
  for (const row of meta.preTokenBalances ?? []) {
    if (row.owner !== wallet || !/^\d+$/.test(row.uiTokenAmount.amount)) continue;
    remember(row.mint);
    const existing = pre.get(row.mint);
    pre.set(row.mint, { amount: (existing?.amount ?? 0n) + BigInt(row.uiTokenAmount.amount), decimals: row.uiTokenAmount.decimals });
  }
  for (const row of meta.postTokenBalances ?? []) {
    if (row.owner !== wallet || !/^\d+$/.test(row.uiTokenAmount.amount)) continue;
    remember(row.mint);
    const existing = post.get(row.mint);
    post.set(row.mint, { amount: (existing?.amount ?? 0n) + BigInt(row.uiTokenAmount.amount), decimals: row.uiTokenAmount.decimals });
  }
  const changes: BalanceChange[] = [];
  for (const mint of mints) {
    const before = pre.get(mint);
    const after = post.get(mint);
    const delta = (after?.amount ?? 0n) - (before?.amount ?? 0n);
    if (delta === 0n) continue;
    const decimals = after?.decimals ?? before?.decimals ?? null;
    const metaInfo = knownTokenMeta("solana", mint);
    changes.push(formatChange(metaInfo?.symbol ?? null, mint, decimals, delta));
  }
  return changes;
}

export async function verifyEvm(
  spec: ChainSpec & { chain: { kind: "evm"; chainId: number } },
  txHash: Hex,
  wallet: string | null,
  reader: EvmVerifyReader,
): Promise<VerifyTxResult> {
  const receipt = await reader.receipt(txHash);
  if (!receipt) {
    const pending = await reader.transaction(txHash);
    if (pending) {
      return {
        kind: "verify_tx",
        chainKey: spec.key,
        tx: txHash,
        status: "pending",
        wallet,
        block: null,
        slot: null,
        confirmations: 0,
        nativeChange: null,
        tokenChanges: [],
        note: "transaction is pending and has not been included in a block yet",
      };
    }
    return {
      kind: "verify_tx",
      chainKey: spec.key,
      tx: txHash,
      status: "not_found",
      wallet,
      block: null,
      slot: null,
      confirmations: null,
      nativeChange: null,
      tokenChanges: [],
      note: NOT_FOUND_NOTE,
    };
  }
  const [head, tx] = await Promise.all([reader.blockNumber(), reader.transaction(txHash)]);
  const confirmations = head >= receipt.blockNumber ? Number(head - receipt.blockNumber) + 1 : null;
  const status: VerifyTxStatus = receipt.status === "success" ? "confirmed" : "failed";
  const gasFee = receipt.gasUsed * receipt.effectiveGasPrice + parseL1Fee(receipt.l1Fee);
  const { tokenChanges, wrappedNativeEthDelta } = status === "confirmed" && wallet ? evmLogDeltas(spec.key, wallet, receipt.logs) : { tokenChanges: [], wrappedNativeEthDelta: 0n };
  let nativeChange: BalanceChange | null = null;
  if (wallet) {
    const target = wallet.toLowerCase();
    const from = (tx?.from ?? receipt.from).toLowerCase();
    const to = (tx?.to ?? receipt.to)?.toLowerCase() ?? null;
    if (status === "failed") {
      nativeChange = formatChange(spec.nativeSymbol, null, 18, from === target ? -gasFee : 0n);
    } else if (tx) {
      let delta = wrappedNativeEthDelta;
      if (from === target) delta -= tx.value + gasFee;
      if (to === target) delta += tx.value;
      nativeChange = formatChange(spec.nativeSymbol, null, 18, delta);
    }
  }
  const note =
    status === "failed"
      ? "transaction reverted on-chain"
      : confirmations === null
        ? "RPC block head is behind the receipt block"
        : wallet
          ? null
          : "no wallet address configured, so balance changes were not derived";
  return {
    kind: "verify_tx",
    chainKey: spec.key,
    tx: txHash,
    status,
    wallet,
    block: Number(receipt.blockNumber),
    slot: null,
    confirmations,
    nativeChange,
    tokenChanges,
    note,
  };
}

export async function verifySolana(signature: string, wallet: string | null, reader: SolanaVerifyReader): Promise<VerifyTxResult> {
  const entry = await reader.status(signature);
  if (!entry) {
    return {
      kind: "verify_tx",
      chainKey: "solana",
      tx: signature,
      status: "not_found",
      wallet,
      block: null,
      slot: null,
      confirmations: null,
      nativeChange: null,
      tokenChanges: [],
      note: NOT_FOUND_NOTE,
    };
  }
  const landed = entry.confirmationStatus === "confirmed" || entry.confirmationStatus === "finalized";
  if (!landed) {
    return {
      kind: "verify_tx",
      chainKey: "solana",
      tx: signature,
      status: "pending",
      wallet,
      block: null,
      slot: entry.slot,
      confirmations: entry.confirmations ?? 0,
      nativeChange: null,
      tokenChanges: [],
      note: "transaction is processed and waiting for confirmation",
    };
  }
  const status: VerifyTxStatus = entry.err !== null && entry.err !== undefined ? "failed" : "confirmed";
  const tx = await reader.transaction(signature);
  let nativeChange: BalanceChange | null = null;
  let tokenChanges: BalanceChange[] = [];
  if (wallet && tx?.meta) {
    const keys = solanaAccountKeys(tx);
    const index = keys.indexOf(wallet);
    if (index >= 0 && index < tx.meta.preBalances.length && index < tx.meta.postBalances.length) {
      const delta = BigInt(tx.meta.postBalances[index]!) - BigInt(tx.meta.preBalances[index]!);
      nativeChange = formatChange("SOL", null, 9, delta);
    } else {
      nativeChange = formatChange("SOL", null, 9, 0n);
    }
    tokenChanges = status === "confirmed" ? solanaTokenChanges(wallet, tx.meta) : [];
  }
  const confirmations = entry.confirmations ?? (entry.confirmationStatus === "finalized" ? SOLANA_FINALIZED_CONFIRMATIONS : null);
  const note =
    status === "failed"
      ? "transaction failed on-chain"
      : !wallet
        ? "no wallet address configured, so balance changes were not derived"
        : !tx?.meta
          ? "transaction details were not available from the RPC"
          : null;
  return {
    kind: "verify_tx",
    chainKey: "solana",
    tx: signature,
    status,
    wallet,
    block: null,
    slot: entry.slot,
    confirmations,
    nativeChange,
    tokenChanges,
    note,
  };
}

function sameBitcoinAddress(a: string, b: string, network: BitcoinNetwork): boolean {
  if (a === b) return true;
  const scriptA = destinationScript(a, network);
  const scriptB = destinationScript(b, network);
  return scriptA !== null && scriptB !== null && sameScript(scriptA, scriptB);
}

export async function verifyBitcoin(
  network: BitcoinNetwork,
  txid: string,
  wallet: string | null,
  reader: BitcoinVerifyReader,
): Promise<VerifyTxResult> {
  const found = await reader.transaction(txid);
  if (!found) {
    return {
      kind: "verify_tx",
      chainKey: BITCOIN_KEY,
      tx: txid,
      status: "not_found",
      wallet,
      block: null,
      slot: null,
      confirmations: null,
      nativeChange: null,
      tokenChanges: [],
      note: NOT_FOUND_NOTE,
    };
  }
  const { detail, tipHeight } = found;
  const status: VerifyTxStatus = detail.confirmed ? "confirmed" : "pending";
  const block = detail.blockHeight;
  const confirmations = detail.confirmed ? (block !== null && tipHeight !== null && tipHeight >= block ? tipHeight - block + 1 : null) : 0;
  let nativeChange: BalanceChange | null = null;
  if (wallet && detail.prevoutComplete) {
    const spent = detail.inputs.filter((input) => input.address !== null && sameBitcoinAddress(input.address, wallet, network)).reduce((sum, input) => sum + input.sats, 0n);
    const received = detail.outputs.filter((output) => output.address !== null && sameBitcoinAddress(output.address, wallet, network)).reduce((sum, output) => sum + output.sats, 0n);
    nativeChange = formatChange("BTC", null, 8, received - spent);
  }
  const note = !detail.confirmed
    ? "transaction is in the mempool and not yet confirmed"
    : !wallet
      ? "no wallet address configured, so balance changes were not derived"
      : !detail.prevoutComplete
        ? "indexer omitted input prevout values, so BTC balance change could not be derived"
        : confirmations === null
          ? "indexer tip height was unavailable, so confirmations could not be computed"
          : null;
  return {
    kind: "verify_tx",
    chainKey: BITCOIN_KEY,
    tx: txid,
    status,
    wallet,
    block,
    slot: null,
    confirmations,
    nativeChange,
    tokenChanges: [],
    note,
  };
}

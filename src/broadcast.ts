import type { AppConfig } from "./config.js";
import type { SendRequest } from "./executor.js";
import { BroadcastError } from "./executor.js";
import type { TransactionSigner } from "./managed-signer.js";
import type { Fill, SendResult, TxOutcome, TxRecord } from "./domain.js";
import { chainByEvmId, chainByKey, reorgDepth } from "./chains.js";
import type { Hex } from "viem";
import { esploraIndexer } from "./bitcoin/esplora.js";
import { BITCOIN_KEY } from "./bitcoin/wallet.js";
import { landedStatus } from "./broadcast/solana.js";
import { isHyperliquidMainnet, nextHyperliquidNonce, readExchangeResponse, readHyperliquidJson } from "./hyperliquid.js";
import { redactError } from "./redact.js";
import type { AgedTx } from "./spend.js";
import { defaultIo, evmContext, journal, onAnyRpc, rpcsFor, runLegs, solanaContext, type Ctx, type PreparedLeg, type SendHooks, type SendIo } from "./broadcast/shared.js";
import { prepareEvmLeg } from "./broadcast/evm.js";
import { prepareSolanaLeg } from "./broadcast/solana.js";
import { vendorResponse } from "./vendor-fetch.js";
export * from "./broadcast/shared.js";
export * from "./broadcast/evm.js";
export * from "./broadcast/solana.js";
export * from "./broadcast/transfers.js";
export * from "./broadcast/hypercore.js";

async function sendHypercore(ctx: Ctx, request: SendRequest): Promise<SendResult> {
  const { config, signer, fetchImpl, secrets } = ctx;
  if (request.hyperliquidActions.length === 0) throw new BroadcastError("hyperliquid action missing", false);
  if (!ctx.hold && signer.backend === "whale-signer"
    && request.hyperliquidActions.some(action => action.type === "updateLeverage")
    && request.hyperliquidActions.some(action => action.type === "order")) {
    throw new BroadcastError("whale-signer leverage orders require trusted batch settlement", false);
  }
  const txs: TxRecord[] = [];
  let fill: Fill | null = null;
  let resting: Array<{ oid?: number }> | undefined;
  let note: string | undefined;
  const signed = [];
  try {
    for (const action of request.hyperliquidActions) signer.checkHyperliquid?.(action);
    for (const action of request.hyperliquidActions) {
      const nonce = nextHyperliquidNonce();
      signed.push({ action, nonce, signature: await signer.signHyperliquid(action, nonce, isHyperliquidMainnet(config.hyperliquidUrl)) });
    }
  } catch (error) {
    throw new BroadcastError(redactError(error, secrets), false);
  }
  for (const { action, nonce, signature } of signed) {
    const order = action.type === "order";
    const record: TxRecord = { chainKey: "hypercore", txHash: `hl:${nonce}`, from: config.hyperliquidAccount ?? signer.evmAddress() ?? "", to: action.type, value: "0", outcome: "pending" };
    if (ctx.hold) {
      txs.push({ ...record, outcome: "signed" });
      continue;
    }
    await journal(ctx, record);
    let body: unknown;
    try {
      const response = await vendorResponse(
        fetchImpl,
        `${config.hyperliquidUrl.replace(/\/$/, "")}/exchange`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action, nonce, signature, vaultAddress: null }),
        },
        false,
      );
      if (!response.ok) throw new Error(`hyperliquid exchange returned ${response.status}`);
      body = await readHyperliquidJson(response);
    } catch (error) {
      throw new BroadcastError(redactError(error, secrets), order);
    }
    const parsed = readExchangeResponse(body);
    if (parsed.status === "err") {
      await ctx.onTx({ ...record, outcome: "reverted", note: parsed.error }).catch(() => undefined);
      throw new BroadcastError(`hyperliquid rejected the action: ${parsed.error}`, false);
    }
    if (action.type === "cancel") {
      const error = parsed.statuses.find((status) => status.error)?.error;
      if (error) {
        note = error;
        txs.push({ ...record, outcome: "reverted", note: error });
      } else {
        txs.push({ ...record, outcome: "landed", note: "canceled" });
      }
      continue;
    }
    if (!order) {
      txs.push({ ...record, outcome: "landed" });
      continue;
    }
    const iocRested = action.orders.some((item, index) => "limit" in item.t && item.t.limit.tif === "Ioc" && parsed.statuses[index]?.resting !== undefined);
    if (iocRested) {
      await ctx.onTx({ ...record, note: "ioc order is resting" }).catch(() => undefined);
      throw new BroadcastError("hyperliquid ioc order is resting", true);
    }
    const rested = parsed.statuses.flatMap((status) => (status.resting !== undefined ? [status.resting] : []));
    const errors = parsed.statuses.flatMap((status) => (status.error !== undefined ? [status.error] : []));
    const filled = parsed.statuses.find((status) => status.filled)?.filled;
    const anyAccepted = (filled && Number(filled.totalSz) > 0) || rested.length > 0;
    if (anyAccepted && errors.length === 0) {
      const notes: string[] = [];
      if (filled && Number(filled.totalSz) > 0) {
        fill = filled;
        notes.push(`filled ${filled.totalSz} at ${filled.avgPx}`);
      }
      if (rested.length > 0) {
        resting = rested;
        const oids = rested.map((item) => item.oid).filter((oid): oid is number => oid !== undefined);
        notes.push(oids.length > 0 ? `resting oid ${oids.join(",")}` : "resting");
      }
      txs.push({ ...record, outcome: "landed", note: notes.join("; ") });
    } else if (anyAccepted) {
      note = `partial rejection: ${errors.join("; ")}`;
      await ctx.onTx({ ...record, outcome: "reverted", note }).catch(() => undefined);
      throw new BroadcastError(`hyperliquid partially rejected the order batch: ${errors.join("; ")}`, true);
    } else {
      note = errors[0] ?? "order not filled";
      txs.push({ ...record, outcome: "reverted", note });
    }
  }
  for (const record of txs) await ctx.onTx(record).catch(() => undefined);
  return { venue: "hypercore", txs, fill, ...(resting ? { resting } : {}), note };
}


export async function broadcastRoute(
  config: AppConfig,
  signer: TransactionSigner | null,
  request: SendRequest,
  capPct: number,
  fetchImpl: typeof fetch = fetch,
  secrets: readonly string[] = [],
  hooks: SendHooks = {},
): Promise<SendResult> {
  if (!signer) throw new BroadcastError("signer is not loaded", false);
  const ctx: Ctx = { config, signer, io: hooks.io ?? defaultIo(config), onTx: hooks.onTx ?? (async () => undefined), fetchImpl, secrets, hold: hooks.hold === true };
  if (request.kind === "hypercore") return sendHypercore(ctx, request);
  if (request.legs.length === 0) throw new BroadcastError("route has no signable leg", false);
  const capBps = Math.round(capPct * 100);
  if (request.kind === "solana") {
    const rpcs = rpcsFor(config, "solana");
    if (rpcs.length === 0) throw new BroadcastError("solana rpc is not configured", false);
    const solana = solanaContext(ctx, rpcs);
    return runLegs((leg, slippageBps) => prepareSolanaLeg(solana, leg, slippageBps, capBps), request.legs, capBps, ctx);
  }
  if (request.chain.kind !== "evm") throw new BroadcastError("evm chain missing", false);
  const spec = chainByEvmId(request.chain.chainId);
  const rpcs = spec ? rpcsFor(config, spec.key) : [];
  if (!spec || rpcs.length === 0) throw new BroadcastError("evm rpc is not configured", false);
  const evm = evmContext(ctx, spec.key, rpcs);
  return runLegs((leg, slippageBps, next) => prepareEvmLeg(evm, leg, slippageBps, next, capBps, request.provider), request.legs, capBps, ctx);
}

// An EVM hash with no receipt on any RPC is dead once the account's nonce, read REORG_DEPTH blocks below
// the head, has passed its nonce: another transaction consumed it, so this one can never be included.
// Without a recorded nonce it stays pending.
export async function lookupAgedTx(config: AppConfig, tx: AgedTx, io: SendIo = defaultIo(config)): Promise<TxOutcome | null> {
  // Bitcoin is not in the chain table. Esplora is the read: confirmed commits the reservation, and a tx that is
  // still in the mempool or not visible yet stays reserved, because the signed bytes can still confirm.
  if (tx.chainKey === BITCOIN_KEY) return config.bitcoin ? esploraIndexer(config.bitcoin.esploraUrl).transactionStatus(tx.txHash) : null;
  const spec = chainByKey(tx.chainKey);
  const rpcs = rpcsFor(config, tx.chainKey);
  if (!spec || rpcs.length === 0) return null;
  if (spec.chain.kind === "evm") {
    const chainId = spec.chain.chainId;
    const depth = reorgDepth(chainId, config.reorgDepthByChainId);
    const mined = tx.from && tx.nonce !== null ? await io.evm(chainId, rpcs).confirmedNonce(tx.from as Hex, depth) : null;
    const receipt = await onAnyRpc(
      rpcs.map((rpc) => io.evm(chainId, [rpc])),
      (rpc) => rpc.receipt(tx.txHash as Hex),
    );
    if (receipt) return receipt.status === "success" ? "landed" : "reverted";
    return mined !== null && tx.nonce !== null && mined > tx.nonce ? "expired" : "pending";
  }
  if (spec.chain.kind === "solana") {
    const status = await io.solana(rpcs).status(tx.txHash, true);
    if (status === null) return "expired";
    return landedStatus(status) ?? "pending";
  }
  return null;
}

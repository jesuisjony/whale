import { nativeValueRefusal } from "./signing-policy/native-value.js";
import { encodeFunctionData, erc20Abi, type Hex } from "viem";
import { rememberApproval } from "./approvals.js";
import { configuredBitcoinSender, HELD, type BitcoinOverrides, type BitcoinSendResult, type SendBitcoin } from "./bitcoin/send.js";
import { chainByKey } from "./chains.js";
import { capFields, dailyCapReason, perTxRefusal } from "./caps.js";
import { resolvePairs } from "./pairs.js";
import { fundingAssets } from "./portfolio.js";
import { swapIntent, type WalletCommand } from "./commands.js";
import { configSecrets, liveSwapBlock, loadConfig, withdrawListed, type AppConfig } from "./config.js";
import { delayed, DelayedTransfer, spotOutcome, type SpotOutcome } from "./spot-outcome.js";
import { verifyTx } from "./verify-tx.js";
import type { TxRecord } from "./domain.js";
import { broadcastRoute, recoverToken, withdrawNative } from "./broadcast.js";
import { submitEvm } from "./broadcast/evm.js";
import { defaultIo, evmContext, rpcsFor } from "./broadcast/shared.js";
import { createBalanceCache } from "./balances.js";
import { chainReader } from "./executor-server/chain-reader.js";
import { createExecutor } from "./executor-server.js";
import { BroadcastError } from "./executor.js";
import { assertApprovedAgent, buildCancel, fetchPerpPosition } from "./hyperliquid.js";
import { withPolicy, type TransactionSigner } from "./managed-signer.js";
import { holdingOf, isNativeAsset, usdPrices } from "./usd-prices.js";
import { checkedDecimals } from "./token-decimals.js";
import { SMALLEST_UNIT } from "./schemas.js";
import { liveTierBlocked, sendBlock } from "./support.js";
import { spendDay, spendJournal } from "./spend.js";
import { fileSpendRows } from "./spend-file.js";
import type { SignerQueue } from "./signer-queue.js";
import { SignerRefusal, whaleSigner, type SignerJobRecord, type WhaleSignerSetup } from "./whale-signer.js";
import { perpIntent, perpMarket, type LocalPerpCancel, type LocalPerpOrder } from "./local-perps.js";
import { bridgeRunner, liveBridge, type LiveBridge, type LiveBridgeResult } from "./local-bridge.js";

export type LocalApproval = { kind: "approve"; idempotencyKey: string; chainKey: string; token: string; spender: string; amount: string };

export type LocalSend = Extract<WalletCommand, { kind: "swap"; mode: "live" } | { kind: "transfer" } | { kind: "send_bitcoin" }> | LocalPerpOrder | LocalPerpCancel | LiveBridge | LocalApproval;

export type LocalSendResult = {
  kind: "swap" | "transfer" | "perp" | "perp_cancel" | "approve";
  status: "signed" | "sent" | "skipped" | "would_send";
  reason: string;
  broadcast: boolean;
  jobs: SignerJobRecord[];
  txs: TxRecord[];
  outcome?: SpotOutcome;
};

export type LocalSendOutcome<C extends LocalSend = LocalSend> = C extends SendBitcoin ? BitcoinSendResult : C extends LiveBridge ? LiveBridgeResult : LocalSendResult;

function settled(kind: LocalSendResult["kind"], jobs: SignerJobRecord[], txs: TxRecord[], fallback: string): LocalSendResult {
  const refused = jobs.find((job) => job.decision === "refused");
  if (refused) throw new SignerRefusal(refused.id, refused.reasons ?? []);
  if (txs.length > 0 && txs.every((tx) => tx.outcome === "signed")) return { kind, status: "signed", reason: HELD, broadcast: false, jobs, txs };
  if (txs.some((tx) => tx.outcome !== "signed")) return { kind, status: "sent", reason: fallback, broadcast: true, jobs, txs };
  return { kind, status: "skipped", reason: fallback, broadcast: false, jobs, txs };
}

export function localSender(env: NodeJS.ProcessEnv, queue: SignerQueue, setup: WhaleSignerSetup, overrides: BitcoinOverrides = {}) {
  const config = loadConfig(env);
  const secrets = configSecrets(config).filter((item) => item.length >= 8);
  const addresses = { evm: setup.evmAddress, solana: setup.solanaAddress };
  const signerFor = (jobs: SignerJobRecord[]): TransactionSigner => withPolicy(whaleSigner(queue, addresses, jobs), config);
  const reader = signerFor([]);
  const database = config.live ? config.databaseUrl : null;
  const spend = !database && setup.spendFile ? spendJournal(null, config, () => spendDay(new Date(), config.spendTimezone), fileSpendRows(setup.spendFile)) : undefined;
  const executor = createExecutor(config, reader, database, {
    spend,
    priceOf: () => null,
    balances: createBalanceCache(chainReader(config, reader), config.balanceCacheMs),
    secrets,
  });
  const hold = !config.live;
  const tierFor = executor.deps.supportTierFor;
  const bitcoinSend = configuredBitcoinSender(config, setup, queue, executor.spend, overrides);
  const sendBitcoin = async (command: SendBitcoin): Promise<BitcoinSendResult> =>
    liveTierBlocked(command.mode, tierFor, "bitcoin") ? { kind: "send_bitcoin", status: "skipped", reason: "chain is not enabled for live sends", jobs: [] } : bitcoinSend(command);
  const perpAccount = config.hyperliquidAccount?.trim() || setup.evmAddress;

  async function spot(result: LocalSendResult): Promise<LocalSendResult> {
    const last = result.txs.at(-1);
    if (!last) return result;
    const outcome = await spotOutcome(last, (request) => verifyTx(config, env, request));
    return { ...result, outcome };
  }

  async function swap(command: Extract<LocalSend, { kind: "swap" }>): Promise<LocalSendResult> {
    const reason = liveSwapBlock(config);
    if (reason) return { kind: "swap", status: "skipped", reason, broadcast: false, jobs: [], txs: [] };
    for (const chainKey of command.sell === "auto" ? [command.buy.chainKey] : [command.sell.chainKey, command.buy.chainKey]) {
      const spec = chainByKey(chainKey);
      if (!spec) return { kind: "swap", status: "skipped", reason: `chain ${chainKey} is disabled`, broadcast: false, jobs: [], txs: [] };
      const blocked = sendBlock("live", tierFor, spec.key, config.enabledChainKeys, false);
      if (blocked) return { kind: "swap", status: "skipped", reason: blocked, broadcast: false, jobs: [], txs: [] };
    }
    const assets = command.sell === "auto" ? fundingAssets(command.buy, config.quoteAssets) : [command.sell];
    const base = swapIntent(command, Date.now(), assets);
    const [priceOf, pairMap] = await Promise.all([
      usdPrices(config, [...assets, command.buy]),
      resolvePairs(config, command.buy.chainKey, command.buy.address),
    ]);
    if (command.sell !== "auto" && priceOf(holdingOf(command.sell)) === null) return { kind: "swap", status: "skipped", reason: `no USD price for ${command.sell.symbol}, so the caps cannot be checked`, broadcast: false, jobs: [], txs: [] };
    const buyPriceUsd = priceOf(holdingOf(command.buy));
    if (buyPriceUsd === null) return { kind: "swap", status: "skipped", reason: `no USD price for ${command.buy.symbol}, so the minimum output cannot be checked`, broadcast: false, jobs: [], txs: [] };
    const jobs: SignerJobRecord[] = [];
    const signer = signerFor(jobs);
    const intent = { ...base, token: { ...base.token, pairMap } };
    let uncertain: TxRecord | undefined;
    const report = await executor.execute(intent, {
      mode: "live",
      priceOf,
      buyPriceUsd,
      send: async (request, onTx) => {
        let latest: TxRecord | undefined;
        try {
          return await broadcastRoute(config, signer, request, config.maxSlippageBps / 100, fetch, secrets, {
            hold,
            onTx: async (record) => {
              await onTx(record);
              latest = record;
            },
          });
        } catch (error) {
          if (error instanceof BroadcastError && error.broadcast) uncertain = latest;
          throw error;
        }
      },
    });
    const result = settled("swap", jobs, report.txs ?? [], report.reason);
    const last = result.txs.at(-1);
    if (uncertain) return { ...result, outcome: delayed(uncertain) };
    if (report.held && last?.outcome === "landed") return { ...result, outcome: delayed(last) };
    return spot(result);
  }

  async function transfer(command: Extract<LocalSend, { kind: "transfer" }>): Promise<LocalSendResult> {
    const skip = (reason: string): LocalSendResult => ({ kind: "transfer", status: "skipped", reason, broadcast: false, jobs: [], txs: [] });
    if (!/^[1-9]\d{0,77}$/.test(command.amount)) return skip("amount is a positive integer in the asset's smallest unit");
    const { asset } = command;
    const spec = chainByKey(asset.chainKey);
    if (!spec) return skip(`chain ${asset.chainKey} is disabled`);
    const blocked = sendBlock("live", tierFor, spec.key, config.enabledChainKeys, false);
    if (blocked) return skip(blocked);
    if (!withdrawListed(config, command.to)) return skip("destination is not in OWNER_WITHDRAW_ADDRESSES");
    const native = isNativeAsset(asset);
    const read = async () => (await executor.deps.readTokenDecimals?.({ chainKey: spec.key, chain: spec.chain, address: asset.address })) ?? null;
    const decimals = native ? (spec.chain.kind === "solana" ? 9 : 18) : await checkedDecimals(asset.symbol, asset.decimals, read);
    if (typeof decimals === "string") return skip(decimals);
    const unit = (await usdPrices(config, [asset]))(holdingOf({ ...asset, decimals }));
    if (unit === null) return skip(`no USD price for ${asset.symbol}, so the caps cannot be checked`);
    const usd = (Number(command.amount) / 10 ** decimals) * unit;
    const overTrade = perTxRefusal(config, spec.key, usd);
    if (overTrade) return skip(overTrade);
    if (native && spec.chain.kind === "evm") {
      const refusal = nativeValueRefusal(BigInt(command.amount), config.maxValueWei);
      if (refusal) return skip(refusal);
    }
    const reserved = await executor.spend.reserve(command.idempotencyKey, usd, undefined, spec.key);
    if (reserved === "cap") return skip(dailyCapReason(config, spec.key));
    if (reserved === "exists") return skip("duplicate spend");
    const jobs: SignerJobRecord[] = [];
    const txs: TxRecord[] = [];
    const onTx = async (tx: TxRecord) => {
      await executor.deps.recordTx?.(command.idempotencyKey, tx);
      txs.push(tx);
    };
    const input = { config, signer: signerFor(jobs), chainKey: spec.key, to: command.to, amount: BigInt(command.amount), secrets, hold, onTx };
    let done: TxRecord | null;
    try {
      done = await (native ? withdrawNative(input) : recoverToken({ ...input, mint: asset.address, decimals }));
    } catch (error) {
      const maybeSent = error instanceof BroadcastError ? error.broadcast : txs.some((tx) => tx.outcome === "pending");
      const last = txs.at(-1);
      if (maybeSent && last && error instanceof Error) throw new DelayedTransfer(error, last);
      if (!maybeSent) await executor.spend.release(command.idempotencyKey).catch(() => undefined);
      if (!jobs.some((job) => job.decision === "refused")) throw error;
      done = null;
    }
    if (done?.outcome === "landed") await executor.spend.commit(command.idempotencyKey).catch(() => undefined);
    else if (done?.outcome !== "pending") await executor.spend.release(command.idempotencyKey).catch(() => undefined);
    return spot(settled("transfer", jobs, done ? [done] : txs, done ? `transfer ${done.outcome}` : "transfer refused"));
  }

  async function perp(command: LocalPerpOrder): Promise<LocalSendResult> {
    const blocked = sendBlock(command.mode, tierFor, "hypercore", config.enabledChainKeys, false);
    if (blocked) return { kind: "perp", status: "skipped", reason: blocked, broadcast: false, jobs: [], txs: [] };
    const market = await perpMarket(config.hyperliquidUrl, command.coin);
    if (!market) return { kind: "perp", status: "skipped", reason: `${command.coin} is not a listed Hyperliquid perp`, broadcast: false, jobs: [], txs: [] };
    if (perpAccount.toLowerCase() !== setup.evmAddress.toLowerCase()) await assertApprovedAgent(config.hyperliquidUrl, perpAccount, setup.evmAddress, fetch);
    const jobs: SignerJobRecord[] = [];
    const signer = signerFor(jobs);
    const report = await executor.execute(perpIntent(command, market, Date.now()), {
      mode: command.mode,
      perpPosition: (coin) => fetchPerpPosition(config.hyperliquidUrl, perpAccount, coin),
      send: (request, onTx) => broadcastRoute(config, signer, request, config.maxSlippageBps / 100, fetch, secrets, { onTx, hold }),
    });
    if (command.mode === "dry_run") return { kind: "perp", status: report.decision === "would_send" ? "would_send" : "skipped", reason: report.reason, broadcast: false, jobs: [], txs: [] };
    return settled("perp", jobs, report.txs ?? [], report.reason);
  }

  async function perpCancel(command: LocalPerpCancel): Promise<LocalSendResult> {
    const skip = (reason: string): LocalSendResult => ({ kind: "perp_cancel", status: "skipped", reason, broadcast: false, jobs: [], txs: [] });
    if (config.killSwitch) return skip("kill switch is on");
    const blocked = sendBlock(command.mode, tierFor, "hypercore", config.enabledChainKeys, false);
    if (blocked) return skip(blocked);
    const market = await perpMarket(config.hyperliquidUrl, command.coin);
    if (!market) return skip(`${command.coin} is not a listed Hyperliquid perp`);
    if (perpAccount.toLowerCase() !== setup.evmAddress.toLowerCase()) await assertApprovedAgent(config.hyperliquidUrl, perpAccount, setup.evmAddress, fetch);
    const action = buildCancel(market.assetIndex, command.oid);
    if (command.mode === "dry_run") {
      return {
        kind: "perp_cancel",
        status: "would_send",
        reason: `hypercore cancel ${market.coin} asset ${market.assetIndex} oid ${command.oid} actions cancel`,
        broadcast: false,
        jobs: [],
        txs: [],
      };
    }
    const jobs: SignerJobRecord[] = [];
    const txs: TxRecord[] = [];
    const signer = signerFor(jobs);
    const onTx = async (tx: TxRecord) => {
      await executor.deps.recordTx?.(command.idempotencyKey, tx);
      txs.push(tx);
    };
    try {
      const result = await broadcastRoute(
        config,
        signer,
        { kind: "hypercore", description: `cancel ${market.coin} ${command.oid}`, chain: { kind: "hypercore", market: "perp" }, legs: [], hyperliquidActions: [action] },
        config.maxSlippageBps / 100,
        fetch,
        secrets,
        { onTx, hold },
      );
      return settled("perp_cancel", jobs, result.txs, result.note ?? `hypercore cancel ${market.coin} oid ${command.oid}`);
    } catch (error) {
      if (error instanceof BroadcastError && !jobs.some((job) => job.decision === "refused")) {
        return { kind: "perp_cancel", status: "skipped", reason: error.message, broadcast: error.broadcast, jobs, txs };
      }
      const refused = jobs.find((job) => job.decision === "refused");
      if (refused) throw new SignerRefusal(refused.id, refused.reasons ?? []);
      throw error;
    }
  }

  async function bridge(command: LiveBridge): Promise<LiveBridgeResult> {
    const jobs: SignerJobRecord[] = [];
    const signer = signerFor(jobs);
    const recordTx = async (key: string, tx: TxRecord) => executor.deps.recordTx?.(key, tx);
    const runner = bridgeRunner({ config, signer, journal: executor.spend, secrets, recordTx });
    const result = await liveBridge({ config, owner: setup.evmAddress, tierFor, jobs, runner }, command);
    const refused = jobs.find((job) => job.decision === "refused");
    if (refused) throw new SignerRefusal(refused.id, refused.reasons ?? []);
    return result;
  }

  async function approve(command: LocalApproval): Promise<LocalSendResult> {
    const skip = (reason: string, jobs: SignerJobRecord[] = [], txs: TxRecord[] = []): LocalSendResult => ({ kind: "approve", status: "skipped", reason, broadcast: false, jobs, txs });
    if (!SMALLEST_UNIT.test(command.amount)) return skip("amount is a positive integer in the asset's smallest unit");
    const spec = chainByKey(command.chainKey);
    if (!spec || spec.chain.kind !== "evm") return skip(`chain ${command.chainKey} is not an EVM chain`);
    const blocked = sendBlock("live", tierFor, spec.key, config.enabledChainKeys, false);
    if (blocked) return skip(blocked);
    const rpcs = rpcsFor(config, spec.key);
    if (rpcs.length === 0) return skip(`no RPC is configured for ${spec.key}`);
    const amount = BigInt(command.amount);
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [command.spender as Hex, amount] });
    const jobs: SignerJobRecord[] = [];
    const txs: TxRecord[] = [];
    const signer = signerFor(jobs);
    const evm = evmContext({ config, signer, io: defaultIo(config), onTx: async (tx) => { txs.push(tx); }, fetchImpl: fetch, secrets, hold }, spec.key, rpcs);
    try {
      const submitted = await submitEvm(evm, { to: command.token as Hex, data, value: 0n, gas: null, purpose: "approve", approval: { token: command.token, amount } }, null);
      if (hold) return spot(settled("approve", jobs, txs.length > 0 ? txs : [submitted.record], HELD));
      const confirmed = await submitted.confirm();
      if (confirmed.records.some((record) => record.outcome === "landed")) {
        rememberApproval({ chainId: spec.chain.chainId, token: command.token, spender: command.spender, owner: setup.evmAddress }, amount);
      }
      const records = confirmed.records.length > 0 ? confirmed.records : txs;
      return spot(settled("approve", jobs, records, `approve ${records[records.length - 1]?.outcome ?? "pending"}`));
    } catch (error) {
      if (error instanceof BroadcastError && !jobs.some((job) => job.decision === "refused")) {
        const result = skip(error.message, jobs, txs);
        const last = txs.at(-1);
        return last ? { ...result, outcome: delayed(last) } : result;
      }
      const refused = jobs.find((job) => job.decision === "refused");
      if (refused) throw new SignerRefusal(refused.id, refused.reasons ?? []);
      throw error;
    }
  }

  const seen = new Map<string, { fingerprint: string; result: Promise<LocalSendOutcome> }>();
  return <C extends LocalSend>(command: C): Promise<LocalSendOutcome<C>> => {
    Object.assign(config, capFields(loadConfig(env)));
    const plain: LocalSend = command;
    if (plain.kind === "send_bitcoin" && plain.mode === "dry_run") return sendBitcoin(plain) as Promise<LocalSendOutcome<C>>;
    const fingerprint = JSON.stringify(plain);
    const known = seen.get(plain.idempotencyKey);
    if (known) return (known.fingerprint === fingerprint ? known.result : Promise.reject(new Error("this idempotencyKey was used for a different command"))) as Promise<LocalSendOutcome<C>>;
    const result: Promise<LocalSendOutcome> =
      plain.kind === "send_bitcoin"
        ? sendBitcoin(plain)
        : plain.kind === "swap"
          ? swap(plain)
          : plain.kind === "perp"
            ? perp(plain)
            : plain.kind === "perp_cancel"
              ? perpCancel(plain)
              : plain.kind === "bridge"
                ? bridge(plain)
                : plain.kind === "approve"
                  ? approve(plain)
                  : transfer(plain);
    seen.set(plain.idempotencyKey, { fingerprint, result });
    result.catch(() => seen.delete(plain.idempotencyKey));
    return result as Promise<LocalSendOutcome<C>>;
  };
}

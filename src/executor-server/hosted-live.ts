import { broadcastRoute, recoverToken, withdrawNative, type SendIo } from "../broadcast.js";
import { dailyCapReason, perTxRefusal } from "../caps.js";
import { addressKey, chainByKey } from "../chains.js";
import { swapIntent } from "../commands.js";
import { configSecrets, liveSwapBlock, type AppConfig } from "../config.js";
import { execute, type ExecutorDeps } from "../executor.js";
import { walletCommandOf, type Send } from "../hosted-commands.js";
import { bridgeRunner, liveBridge } from "../local-bridge.js";
import { ownBridgeAddresses, type TransactionSigner } from "../managed-signer.js";
import { spendDay, spendJournal } from "../spend.js";
import { sendBlock } from "../support.js";
import { checkedDecimals } from "../token-decimals.js";
import { holdingOf, isNativeAsset, usdPrices } from "../usd-prices.js";

export function hostedLive(config: AppConfig, managed: TransactionSigner, runtime: ExecutorDeps, io?: SendIo, makeBridgeRunner = bridgeRunner) {
  const secrets = configSecrets(config).filter((value) => value.length >= 8);
  return async (command: Send, usd: number, sender: string, agentId: string) => {
    const kind = command.kind;
    const skip = (reason: string) => ({ kind, status: "skipped", broadcast: false, reason });
    const chainKey = command.kind === "bridge" ? command.fromChainKey : command.chainKey;
    if (command.mode !== "live" || !config.live || runtime.mode !== "live" || managed.backend !== "turnkey") return skip("hosted live execution requires Turnkey and broadcast");
    if (config.killSwitch || !runtime.killSwitchEnabled || await runtime.killSwitchEnabled()) return skip("kill switch is on or unavailable");
    const blocked = sendBlock("live", runtime.supportTierFor, chainKey, config.enabledChainKeys, false);
    if (blocked) return skip(blocked);
    if (kind === "swap") {
      const reason = liveSwapBlock(config);
      if (reason) return skip(reason);
    }
    const family = chainByKey(chainKey)?.chain.kind;
    const owner = family === "evm" ? managed.evmAddress() : family === "solana" ? managed.solanaAddress() : null;
    if (!owner || addressKey(chainKey, owner) !== addressKey(chainKey, sender)) return skip("sender does not match the managed signer");
    if (!Number.isFinite(usd) || usd <= 0 || !runtime.recordSpend || !runtime.commitSpend || !runtime.releaseSpend || !runtime.recordTx) return skip("missing spend reservation or journal");
    const over = perTxRefusal(config, chainKey, usd);
    if (over) return skip(over);
    const key = `hosted:${agentId}:${command.idempotencyKey}`;
    const wallet = walletCommandOf(command);
    let signed = false;
    const beforeSign = async () => {
      if (await runtime.killSwitchEnabled?.() !== false) throw new Error("kill switch is on or unavailable");
    };
    const signer: TransactionSigner = {
      ...managed,
      async signEvm(input) {
        await beforeSign();
        const raw = await managed.signEvm(input);
        signed = true;
        return raw;
      },
      async signSolana(input, context) {
        await beforeSign();
        const raw = await managed.signSolana(input, context);
        signed = true;
        return raw;
      },
    };
    const uncertain = { kind, status: "unknown", reason: "submission uncertain. Do not retry with another key" };
    if (wallet.kind === "bridge") {
      if (!config.databaseUrl) return skip("bridge requires a persistent spend journal");
      const journal = spendJournal(config.databaseUrl, config, () => spendDay(new Date(), config.spendTimezone));
      const bridgeConfig = { ...config, withdrawAllowlist: [...config.withdrawAllowlist, ...ownBridgeAddresses(managed)] };
      const runner = makeBridgeRunner({ config: bridgeConfig, signer, journal, secrets, recordTx: runtime.recordTx });
      const result = await liveBridge({ config: bridgeConfig, owner, reservedUsd: usd, priceOf: runtime.priceOf ?? undefined, tierFor: runtime.supportTierFor, jobs: [], runner }, { ...wallet, mode: "live", idempotencyKey: key });
      if (!result.broadcast) return signed ? uncertain : skip("bridge refused by route or signing policy");
      return { kind, status: "sent", broadcast: true, txs: result.txs.map((tx) => "txHash" in tx ? tx.txHash : tx.hash) };
    }
    if (wallet.kind !== "quote" && wallet.kind !== "transfer") return skip("unsupported live operation");
    const asset = wallet.kind === "quote" ? wallet.sell : wallet.asset;
    const amount = wallet.kind === "quote" ? wallet.sellAmount : wallet.amount;
    const native = isNativeAsset(asset);
    const decimals = native ? (family === "solana" ? 9 : 18) : await checkedDecimals(asset.symbol, asset.decimals, async () => await runtime.readTokenDecimals?.(asset) ?? null);
    if (typeof decimals === "string") return skip(decimals);
    const assets = wallet.kind === "quote" ? [asset, wallet.buy] : [asset];
    const priceOf = assets.every((token) => runtime.priceOf?.(holdingOf(token)) != null) && runtime.priceOf ? runtime.priceOf : await usdPrices(config, assets);
    const unit = priceOf(holdingOf(asset));
    if (!unit || !Number.isFinite(unit) || unit <= 0 || Number(amount) / 10 ** decimals * unit > usd) return skip("sell price unavailable or value exceeds the reservation");
    if (wallet.kind === "quote") {
      const buyPriceUsd = priceOf(holdingOf(wallet.buy));
      if (!buyPriceUsd || !Number.isFinite(buyPriceUsd) || buyPriceUsd <= 0) return skip("buy price unavailable");
      const intent = swapIntent({ ...wallet, kind: "swap", mode: "live", sell: { ...asset, decimals }, idempotencyKey: key, notionalUsd: usd }, Date.now());
      const result = await execute(intent, {
        ...runtime, priceOf, buyPriceUsd,
        send: (request, onTx) => broadcastRoute(config, signer, request, wallet.slippageBps / 100, fetch, secrets, { io, onTx }),
      });
      if (result.decision !== "sent") return signed ? uncertain : skip("swap refused by executor or signing policy");
      return { kind, status: "sent", broadcast: true, txs: result.txs?.map((tx) => tx.txHash) };
    }
    if (!config.withdrawAllowlist.some((address) => addressKey(chainKey, address) === addressKey(chainKey, wallet.to))) return skip("destination is outside the executor allowlist");
    if (native && family === "solana" && !Number.isSafeInteger(Number(amount))) return skip("native transfer exceeds safe precision");
    const reserved = await runtime.recordSpend(key, usd, undefined, chainKey);
    if (reserved === "cap") return skip(dailyCapReason(config, chainKey));
    if (reserved === "exists") return skip("duplicate spend");
    const input = { config, signer, chainKey, to: wallet.to, amount: BigInt(amount), secrets, io, onTx: runtime.recordTx.bind(null, key) };
    try {
      const tx = await (native ? withdrawNative(input) : recoverToken({ ...input, mint: asset.address, decimals }));
      if (tx.outcome === "landed") await runtime.commitSpend(key);
      else if (tx.outcome !== "pending") await runtime.releaseSpend(key);
      return { kind, status: "sent", broadcast: true, txs: [tx.txHash], outcome: tx.outcome };
    } catch {
      if (signed) return uncertain;
      await runtime.releaseSpend(key);
      return skip("transfer refused before signing");
    }
  };
}

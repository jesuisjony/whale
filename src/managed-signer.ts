import { SOLANA_CHAIN_ID } from "./signing-policy/bridge-tokens.js";
import { independentFloor } from "./signing-policy/market-observation.js";
import { outputTerms } from "./signing-policy/output-review.js";
import { swapTerms } from "./signing-policy/swap-terms.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { VersionedTransaction } from "@solana/web3.js";
import { isAddress, recoverTypedDataAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { AppConfig } from "./config.js";
import { agentTypedData, isHyperliquidMainnet, signL1Action, signWithdraw, type HyperliquidAction, type HyperliquidSignature, type WithdrawAction } from "./hyperliquid.js";
import { isSolanaAddress, loadSigner, signerSecrets, solanaSigner, type SignerMaterial } from "./signer.js";
import { assertEvmFee, assertEvmSigning, assertHyperliquidSigning, assertHyperliquidWithdraw, assertSolanaSigning, routersForChain, type EvmApproval, type EvmPurpose, type SolanaMessage } from "./signing-policy.js";
import { assertLiveEdges, drainTimeoutMs, serviceTokens } from "./config.js";
import { chainByKey } from "./chains.js";
import { assertSchemeImplemented } from "./signature-schemes.js";
import { serializeEvmRequest, verifiedEvmTransaction, verifiedSolanaTransaction, type EvmTxRequest } from "./signatures.js";

export type EvmSignInput = {
  chainId: number;
  to: Hex;
  data: Hex;
  value: bigint;
  gas: bigint;
  nonce: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  purpose: EvmPurpose;
  nativeSell?: boolean;
  approval?: EvmApproval;
  charge?: EvmApproval;
  minBridgeOutput?: bigint;
};

export interface TransactionSigner {
  readonly backend: "turnkey" | "keystore" | "whale-signer";
  evmAddress(): string | null;
  solanaAddress(): string | null;
  signEvm(input: EvmSignInput): Promise<Hex>;
  signSolana(serialized: Uint8Array, context?: { buyMint: string | null }): Promise<Uint8Array>;
  checkHyperliquid?(action: HyperliquidAction): void;
  signHyperliquid(action: HyperliquidAction, nonce: number, isMainnet: boolean): Promise<HyperliquidSignature>;
  signHyperliquidWithdraw?(action: WithdrawAction): Promise<HyperliquidSignature>;
}

export type TurnkeyApi = {
  signEvm(unsigned: Hex, address: string): Promise<Hex>;
  signSolana(unsignedBase64: string, address: string): Promise<string>;
  signEip712(payload: string, address: string): Promise<{ r: string; s: string; v: string }>;
};

const SIGNING_SLIPPAGE_HEADROOM_BPS = 300;

function policyConfig(config: AppConfig) {
  return {
    withdrawAllowlist: config.withdrawAllowlist,
    maxValueWei: config.maxValueWei,
    allowHotApproval: config.allowHotApproval,
    solanaPrograms: config.solanaProgramAllowlist,
    maxLeverage: config.maxLeverage,
    maxOrderUsd: config.maxUsdPerTrade === null ? null : config.maxUsdPerTrade * (1 + (config.slippageHardMaxBps ?? SIGNING_SLIPPAGE_HEADROOM_BPS) / 10_000),
    sellLimits: config.hypercoreSellLimits,
    recoveryTokens: config.tokenRecoveryAllowlist,
    allowOpaqueSwap: config.lifiLive,
    bridgeChainIds: [...config.enabledChainKeys].flatMap((key) => {
      const chain = chainByKey(key)?.chain;
      return chain?.kind === "evm" ? [chain.chainId] : chain?.kind === "solana" ? [SOLANA_CHAIN_ID] : [];
    }),
    maxBridgeFeeBps: config.maxBridgeFeeBps ?? undefined,
  };
}

export function ownBridgeAddresses(signer: TransactionSigner): string[] {
  if (signer.backend !== "turnkey") return [];
  const addresses: string[] = [];
  const evm = signer.evmAddress();
  const solana = signer.solanaAddress();
  if (evm && isAddress(evm, { strict: false })) addresses.push(evm);
  if (solana && isSolanaAddress(solana)) addresses.push(solana);
  return addresses;
}

export function withPolicy(inner: TransactionSigner, config: AppConfig): TransactionSigner {
  const policy = policyConfig(config);
  return {
    backend: inner.backend,
    evmAddress: () => inner.evmAddress(),
    solanaAddress: () => inner.solanaAddress(),
    async signEvm(input) {
      assertSchemeImplemented("evm", config.pqSchemes.evm);
      assertEvmFee(config.evmFeeLimits[input.chainId], input);
      assertEvmSigning({
        ...input,
        ...policy,
        withdrawAllowlist: input.purpose === "bridge" ? [...policy.withdrawAllowlist, ...ownBridgeAddresses(inner)] : policy.withdrawAllowlist,
        routers: routersForChain(config.routerAllowlist, input.chainId),
        settlers: routersForChain(config.zeroExSettlers, input.chainId),
        owner: inner.evmAddress() ?? "",
        nativeSell: input.nativeSell === true,
      });
      if (swapTerms(input.data)?.provider === "lifi") {
        const terms = outputTerms(input.chainId, input.value, input.data);
        if (!terms || !independentFloor(terms.market, terms.minimum, Math.floor(Date.now() / 1000))) {
          throw new Error("independent LI.FI output check failed");
        }
        throw new Error("atomic LI.FI recipient settlement is unverified");
      }
      return inner.signEvm(input);
    },
    async signSolana(serialized, context) {
      assertSchemeImplemented("solana", config.pqSchemes.solana);
      const expected = inner.solanaAddress();
      if (!expected) throw new Error("solana signer is not loaded");
      assertSolanaSigning({
        message: solanaMessage(serialized),
        expectedFeePayer: expected,
        allowlist: policy.solanaPrograms,
        withdrawAllowlist: policy.withdrawAllowlist,
        maxTipLamports: config.jitoTipLamports,
        maxPriorityLamports: config.solanaMaxPriorityLamports,
      });
      return inner.signSolana(serialized, context);
    },
    checkHyperliquid(action) {
      assertSchemeImplemented("evm", config.pqSchemes.evm);
      assertHyperliquidSigning(action, policy);
    },
    async signHyperliquid(action, nonce, isMainnet) {
      assertSchemeImplemented("evm", config.pqSchemes.evm);
      assertHyperliquidSigning(action, policy);
      return inner.signHyperliquid(action, nonce, isMainnet);
    },
    async signHyperliquidWithdraw(action) {
      assertSchemeImplemented("evm", config.pqSchemes.evm);
      if (!inner.signHyperliquidWithdraw) throw new Error("hypercore: this signer cannot sign withdrawals");
      assertHyperliquidWithdraw(action, {
        owner: inner.evmAddress() ?? "",
        withdrawAllowlist: policy.withdrawAllowlist,
        maxWithdrawUsd: config.maxWithdrawAmount,
        isMainnet: isHyperliquidMainnet(config.hyperliquidUrl),
      });
      return inner.signHyperliquidWithdraw(action);
    },
  };
}

function solanaMessage(serialized: Uint8Array): SolanaMessage {
  const { message } = VersionedTransaction.deserialize(serialized);
  const keys = message.staticAccountKeys.map((key) => key.toBase58());
  return {
    feePayer: keys[0] ?? "",
    staticKeys: keys,
    instructions: message.compiledInstructions.map((ix) => ({
      program: keys[ix.programIdIndex] ?? "",
      accounts: ix.accountKeyIndexes.map((index) => keys[index] ?? null),
      data: ix.data,
    })),
  };
}

export function keystoreSigner(material: SignerMaterial): TransactionSigner {
  return {
    backend: "keystore",
    evmAddress: () => material.evmAddress,
    solanaAddress: () => material.solanaAddress,
    async signEvm(input) {
      if (!material.evm) throw new Error("evm signer is not loaded");
      const raw = material.evm.reveal();
      const account = privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex);
      return account.signTransaction({
        type: "eip1559",
        chainId: input.chainId,
        to: input.to,
        data: input.data,
        value: input.value,
        gas: input.gas,
        nonce: input.nonce,
        maxFeePerGas: input.maxFeePerGas,
        maxPriorityFeePerGas: input.maxPriorityFeePerGas,
      });
    },
    async signSolana(serialized) {
      const tx = VersionedTransaction.deserialize(serialized);
      tx.sign([solanaSigner(material)]);
      return tx.serialize();
    },
    async signHyperliquid(action, nonce, isMainnet) {
      if (!material.hyperliquid) throw new Error("hyperliquid agent key is not loaded");
      return signL1Action(material.hyperliquid, action, nonce, isMainnet);
    },
    async signHyperliquidWithdraw(action) {
      if (!material.evm) throw new Error("hypercore: a withdrawal needs the wallet's evm key");
      return signWithdraw(material.evm, action);
    },
  };
}

export function turnkeySigner(api: TurnkeyApi, addresses: { evm: string | null; solana: string | null; hyperliquid: string | null }): TransactionSigner {
  return {
    backend: "turnkey",
    evmAddress: () => addresses.evm,
    solanaAddress: () => addresses.solana,
    async signEvm(input) {
      if (!addresses.evm) throw new Error("evm signer is not loaded");
      const request = evmRequest(input);
      const signed = await api.signEvm(serializeEvmRequest(request), addresses.evm);
      return verifiedEvmTransaction(signed, request, addresses.evm);
    },
    async signSolana(serialized) {
      if (!addresses.solana) throw new Error("solana signer is not loaded");
      const signed = await api.signSolana(Buffer.from(serialized).toString("base64"), addresses.solana);
      return verifiedSolanaTransaction(Buffer.from(signed, "base64"), serialized, addresses.solana);
    },
    async signHyperliquid(action, nonce, isMainnet) {
      if (!addresses.hyperliquid) throw new Error("hyperliquid agent key is not loaded");
      const typed = agentTypedData(action, nonce, isMainnet);
      const raw = await api.signEip712(JSON.stringify(typed), addresses.hyperliquid);
      const signature = { r: word(raw.r), s: word(raw.s), v: recoveryId(raw.v) };
      if (BigInt(signature.r) === 0n || BigInt(signature.s) === 0n) throw new Error("hyperliquid: signature is zero");
      const signer = await recoverTypedDataAddress({ ...typed, signature: { r: signature.r, s: signature.s, v: BigInt(signature.v) } }).catch(() => null);
      if (signer?.toLowerCase() !== addresses.hyperliquid.toLowerCase()) throw new Error("hyperliquid: signature does not recover to the agent");
      return signature;
    },
  };
}

function evmRequest(input: EvmSignInput): EvmTxRequest {
  return {
    chainId: input.chainId,
    to: input.to,
    data: input.data,
    value: input.value,
    gas: input.gas,
    nonce: input.nonce,
    maxFeePerGas: input.maxFeePerGas,
    maxPriorityFeePerGas: input.maxPriorityFeePerGas,
  };
}

export function turnkeyApiFromEnv(env: NodeJS.ProcessEnv, organization = env.TURNKEY_ORGANIZATION_ID): TurnkeyApi | null {
  const { TURNKEY_API_PUBLIC_KEY: apiPublicKey, TURNKEY_API_PRIVATE_KEY: apiPrivateKey } = env;
  if (!apiPublicKey || !apiPrivateKey) return null;
  const apiClient = async () => {
    if (!organization?.trim()) throw new Error("Turnkey signing requires an organization");
    const { Turnkey } = await import("@turnkey/sdk-server");
    return new Turnkey({
      apiBaseUrl: env.TURNKEY_API_BASE ?? "https://api.turnkey.com",
      apiPublicKey, apiPrivateKey, defaultOrganizationId: organization,
    }).apiClient();
  };
  return {
    async signEvm(unsigned, address) {
      const client = await apiClient();
      const result = await client.signTransaction({ signWith: address, unsignedTransaction: unsigned.replace(/^0x/, ""), type: "TRANSACTION_TYPE_ETHEREUM" });
      const signed = "signedTransaction" in result ? result.signedTransaction : "";
      if (!signed) throw new Error("turnkey evm sign returned no transaction");
      return `0x${signed.replace(/^0x/i, "")}`;
    },
    async signSolana(unsignedBase64, address) {
      const client = await apiClient();
      const unsignedTransaction = Buffer.from(unsignedBase64, "base64").toString("hex");
      const result = await client.signTransaction({ signWith: address, unsignedTransaction, type: "TRANSACTION_TYPE_SOLANA" });
      const signed = "signedTransaction" in result ? result.signedTransaction : "";
      if (!signed) throw new Error("turnkey solana sign returned no transaction");
      return Buffer.from(signed, "hex").toString("base64");
    },
    async signEip712(payload, address) {
      const client = await apiClient();
      const result = await client.signRawPayload({
        signWith: address,
        payload,
        encoding: "PAYLOAD_ENCODING_EIP712",
        hashFunction: "HASH_FUNCTION_NO_OP",
      });
      return { r: result.r, s: result.s, v: result.v };
    },
  };
}

const RAW_KEY_ENV = ["EVM_PRIVATE_KEY", "SOLANA_SECRET_KEY", "HYPERLIQUID_AGENT_KEY", "KEYSTORE_PATH", "KEYSTORE_PASSPHRASE"] as const;

type HostedSigner = { publicKey: string; forOrganization(organization: string): TransactionSigner };

export type ManagedSigner = { signer: (TransactionSigner & { hosted?: HostedSigner }) | null; secrets: string[] };

export function loadManagedSigner(env: NodeJS.ProcessEnv, config: AppConfig): ManagedSigner {
  if (config.live) {
    const present = RAW_KEY_ENV.filter((name) => env[name]);
    scrubRawKeys(env);
    if (present.length > 0) throw new Error(`live mode refuses raw key material in ${present.join(", ")}`);
  }
  const turnkey = [env.TURNKEY_API_PRIVATE_KEY, env.TURNKEY_API_PUBLIC_KEY].filter((item): item is string => Boolean(item));
  const hosted = config.databaseUrl && env.HOSTED_SERVICE_TOKEN?.trim();
  if ((env.TURNKEY_ORGANIZATION_ID || hosted) && env.TURNKEY_API_PUBLIC_KEY && env.TURNKEY_API_PRIVATE_KEY && env.TURNKEY_EVM_ADDRESS) {
    scrubRawKeys(env);
    const addresses = {
      evm: env.TURNKEY_EVM_ADDRESS,
      solana: env.TURNKEY_SOLANA_ADDRESS ?? null,
      hyperliquid: env.TURNKEY_HYPERLIQUID_ADDRESS ?? null,
    };
    const forOrganization = (organization: string) => {
      const api = turnkeyApiFromEnv(env, organization);
      if (!api) throw new Error("Turnkey credentials unavailable");
      return withPolicy(turnkeySigner(api, addresses), config);
    };
    const signer = forOrganization(env.TURNKEY_ORGANIZATION_ID ?? "");
    return { signer: { ...signer, hosted: { publicKey: env.TURNKEY_API_PUBLIC_KEY.toLowerCase(), forOrganization } }, secrets: turnkey };
  }
  if (config.live) throw new Error("live mode requires Turnkey");
  let material: SignerMaterial | null;
  try {
    material = loadSigner(env);
  } finally {
    scrubRawKeys(env);
  }
  return { signer: material ? withPolicy(keystoreSigner(material), config) : null, secrets: [...turnkey, ...signerSecrets(material)] };
}

function scrubRawKeys(env: NodeJS.ProcessEnv): void {
  for (const name of RAW_KEY_ENV) delete env[name];
}

export function tokenMatches(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

function word(value: string): Hex {
  const hex = value.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{1,64}$/.test(hex)) throw new Error("hyperliquid: signature is not hex");
  return `0x${hex.padStart(64, "0")}`;
}

function recoveryId(v: string): number {
  const parsed = Number.parseInt(v.replace(/^0x/i, ""), 16);
  if (parsed === 0 || parsed === 1) return parsed + 27;
  if (parsed === 27 || parsed === 28) return parsed;
  throw new Error("hyperliquid: signature v is not a recovery id");
}

function assertTokens(name: string, tokens: readonly string[], required: boolean): void {
  if (required && tokens.length === 0) throw new Error(`${name} is required`);
  if (tokens.some((token) => token.length < 16)) throw new Error(`${name} must be at least 16 characters`);
}

export function assertBoot(config: AppConfig, service: "executor" | "resolver", env: NodeJS.ProcessEnv = process.env): void {
  assertTokens("RESOLVER_AUTH_TOKEN", config.resolverAuthTokens, service === "resolver" || config.resolverUrl !== null);
  const allTokens = serviceTokens(config);
  if (new Set(allTokens).size !== allTokens.length) throw new Error("EXECUTOR_AUTH_TOKEN, RESOLVER_AUTH_TOKEN and strategy tokens must all differ");
  if (service === "executor") {
    assertTokens("EXECUTOR_AUTH_TOKEN", config.executorAuthTokens, true);
    for (const [id, strategy] of Object.entries(config.strategies)) assertTokens(`STRATEGY_CAPS_JSON token for ${id}`, strategy.tokens, true);
    if (config.live && config.reconcileAfterMinutes * 60_000 <= drainTimeoutMs(config)) {
      throw new Error("RECONCILE_AFTER_MINUTES must exceed the send bound so reconcile never touches an in-flight send");
    }
  }
  if (env.RAILWAY_PUBLIC_DOMAIN) throw new Error("a public Railway domain is set. Remove it and use the private network.");
  if (env.WITHDRAW_ENABLED !== undefined || config.withdrawEnabled) throw new Error("WITHDRAW_ENABLED is closed");
  assertLiveEdges(config, env);
}

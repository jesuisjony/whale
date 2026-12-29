import { PublicKey } from "@solana/web3.js";
import { decodeFunctionData, erc20Abi, toFunctionSelector, type Hex } from "viem";
import { nativeValueRefusal } from "./signing-policy/native-value.js";
import { isAllowanceHolderExec, swapTerms, type SwapTerms } from "./signing-policy/swap-terms.js";
import { bridgeSpenders, checkBridge } from "./signing-policy/bridge-terms.js";
import { lifiCharge, lifiStepRefusal } from "./signing-policy/lifi-steps.js";
import { ATA_PROGRAM, COMPUTE_BUDGET_PROGRAM, JITO_TIP_ACCOUNTS, JUPITER_PROGRAM_ID, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, WSOL_MINT, associatedTokenAddress, evmChainIds, wrappedSolAccount } from "./signing-policy/constants.js";
import { chainByEvmId, L1_DATA_FEE_CHAIN_IDS, type EvmFeeLimit } from "./chains.js";

export * from "./signing-policy/constants.js";
export * from "./signing-policy/swap-terms.js";
export * from "./signing-policy/lifi-steps.js";
export * from "./signing-policy/bridge-terms.js";
export * from "./signing-policy/bridge-tokens.js";
export * from "./signing-policy/turnkey.js";
export * from "./signing-policy/hypercore.js";
export * from "./signing-policy/bitcoin.js";

const SOLANA_QUOTE_MINTS = [WSOL_MINT, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"] as const;

export type EvmPurpose = "swap" | "approve" | "revoke" | "withdraw" | "bridge";
export type EvmApproval = { token: string; amount: bigint };

const RELAY_DEPOSITS = new Set([
  toFunctionSelector("depositErc20(address,address,uint256,bytes32)"),
  toFunctionSelector("depositNative(address,bytes32)"),
]);

const EXACT_APPROVAL_LIMIT = 2n ** 255n;

export function routersForChain(allowlist: Readonly<Record<number, readonly string[]>>, chainId: number): readonly string[] {
  return allowlist[chainId] ?? [];
}

type EvmSigningInput = {
  chainId: number;
  to: string;
  data: Hex;
  value: bigint;
  purpose: EvmPurpose;
  routers: readonly string[];
  settlers: readonly string[];
  withdrawAllowlist: readonly string[];
  maxValueWei: bigint | null;
  allowHotApproval: boolean;
  owner: string;
  allowOpaqueSwap: boolean;
  nativeSell?: boolean;
  recoveryTokens?: readonly string[];
  approval?: EvmApproval;
  charge?: EvmApproval;
  minBridgeOutput?: bigint;
  bridgeChainIds?: readonly number[];
  maxBridgeFeeBps?: number;
};

function evmChain(chainId: number): string {
  return `${chainByEvmId(chainId)?.key ?? "unknown"} (chain id ${chainId})`;
}

function refusedOn<T>(chain: string, check: () => T): T {
  try {
    return check();
  } catch (error) {
    throw new Error(`${chain}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

type EvmFeeFields = { chainId: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; data: Hex };

export function assertEvmFee(limit: EvmFeeLimit | undefined, tx: EvmFeeFields): void {
  refusedOn(evmChain(tx.chainId), () => checkEvmFee(limit, tx));
}

function checkEvmFee(limit: EvmFeeLimit | undefined, tx: EvmFeeFields): void {
  if (tx.gas <= 0n || tx.maxPriorityFeePerGas < 0n) throw new Error("EVM fee fields are invalid");
  if (tx.maxPriorityFeePerGas > tx.maxFeePerGas) throw new Error("priority fee exceeds maxFeePerGas");
  if (!limit) return;
  if (tx.gas > limit.maxGas) throw new Error("EVM gas limit exceeds the signing policy");
  if (tx.maxFeePerGas > limit.maxFeePerGas) throw new Error("EVM maxFeePerGas exceeds the signing policy");
  if (!L1_DATA_FEE_CHAIN_IDS.has(tx.chainId) || !limit.l1) return;
  if ((tx.data.length - 2) / 2 > limit.l1.maxDataBytes) throw new Error(`calldata is above the ${limit.l1.maxDataBytes}-byte cap the L1 fee budget covers`);
}

export function assertEvmSigning(input: EvmSigningInput): void {
  refusedOn(evmChain(input.chainId), () => checkEvmSigning(input));
}

function checkEvmSigning(input: EvmSigningInput): void {
  if (!evmChainIds().includes(input.chainId)) throw new Error("chain is not in the signing policy");
  const refusal = nativeValueRefusal(input.value, input.maxValueWei);
  if (refusal) throw new Error(refusal);
  const to = input.to.toLowerCase();
  const allowlisted = (address: string) => input.withdrawAllowlist.some((item) => item.toLowerCase() === address.toLowerCase());
  if (input.purpose === "withdraw") {
    if (input.data === "0x") {
      if (!allowlisted(to)) throw new Error("withdraw destination is not allowlisted");
      return;
    }
    if (input.value !== 0n) throw new Error("token withdraw must not attach native value");
    let destination = "";
    try {
      const decoded = decodeFunctionData({ abi: erc20Abi, data: input.data });
      if (decoded.functionName !== "transfer") throw new Error("withdraw calldata is not a transfer");
      destination = String(decoded.args[0]);
    } catch (error) {
      if (error instanceof Error && error.message === "withdraw calldata is not a transfer") throw error;
      throw new Error("withdraw calldata is not a transfer");
    }
    if (!allowlisted(destination)) throw new Error("withdraw destination is not allowlisted");
    const recovery = new Set((input.recoveryTokens ?? []).map((item) => item.toLowerCase()));
    if (!recovery.has(to)) throw new Error("token is not in the recovery allowlist");
    return;
  }
  if (input.purpose === "approve" || input.purpose === "revoke") {
    assertApproval(input, to);
    return;
  }
  if (input.purpose === "bridge") {
    checkBridge({ ...input, allowlist: input.withdrawAllowlist, chainIds: input.bridgeChainIds ?? [], maxFeeBps: input.maxBridgeFeeBps });
    return;
  }
  if (input.nativeSell !== true && input.value !== 0n) throw new Error("token sell must not attach native value");
  const routers = new Set(input.routers.map((item) => item.toLowerCase()));
  if (routers.size === 0) throw new Error("router allowlist is empty");
  if (!routers.has(to)) throw new Error("transaction destination is not an allowlisted router");
  const terms = swapTerms(input.data);
  if (terms) {
    if (terms.recipient.toLowerCase() !== input.owner.toLowerCase()) throw new Error("swap recipient is not the hot wallet");
    if (terms.provider === "zeroex") {
      if (!terms.exec) throw new Error("direct Settler calls are not accepted without decodable actions");
      assertSettler(terms, to, input.settlers);
    }
    if (terms.provider === "lifi") {
      const refusal = lifiStepRefusal(input.chainId, terms.steps, lifiCharge(terms.deposit, input.value));
      if (refusal) throw new Error(refusal);
    }
    return;
  }
  if (isAllowanceHolderExec(input.data)) throw new Error("0x exec does not call a Settler");
  if (RELAY_DEPOSITS.has(input.data.slice(0, 10).toLowerCase() as Hex)) throw new Error("Relay deposits are quote-only");
  if (!input.allowOpaqueSwap || bridgeSpenders(input.chainId).some((item) => item.toLowerCase() === to)) throw new Error("swap calldata does not name a checkable recipient");
}

// AllowanceHolder.exec lends the sold-token allowance to `operator` for one call into `target`, so both must be a pinned Settler.
function assertSettler(terms: Extract<SwapTerms, { provider: "zeroex" }>, to: string, settlers: readonly string[]): void {
  const pinned = new Set(settlers.map((item) => item.toLowerCase()));
  const target = (terms.exec?.target ?? to).toLowerCase();
  if (terms.exec && terms.exec.operator.toLowerCase() !== target) throw new Error("0x exec operator is not its target");
  if (!pinned.has(target)) throw new Error("0x target is not a pinned Settler");
}

function assertApproval(input: EvmSigningInput, to: string): void {
  if (input.value !== 0n) throw new Error("approval must not attach native value");
  if (!input.approval || input.approval.token.toLowerCase() !== to) throw new Error("approval target is not the sold token");
  let spender = "";
  let amount = 0n;
  try {
    const decoded = decodeFunctionData({ abi: erc20Abi, data: input.data });
    if (decoded.functionName !== "approve") throw new Error("approval calldata is not approve");
    spender = String(decoded.args[0]).toLowerCase();
    amount = decoded.args[1];
  } catch {
    throw new Error("approval calldata is not approve");
  }
  if (input.purpose === "revoke") {
    if (amount !== 0n) throw new Error("revoke amount is not zero");
    return;
  }
  if (!input.allowHotApproval) throw new Error("approval is not cached");
  if (amount === 0n || amount >= EXACT_APPROVAL_LIMIT || amount !== input.approval.amount) throw new Error("approval amount is not the exact sell amount");
  if (![...input.routers, ...bridgeSpenders(input.chainId)].some((item) => item.toLowerCase() === spender)) throw new Error("approval spender is not an allowlisted router");
}

export type SolanaInstruction = { program: string; accounts: readonly (string | null)[]; data: Uint8Array };
export type SolanaMessage = { feePayer: string; staticKeys: readonly string[]; instructions: readonly SolanaInstruction[] };

type SolanaFees = { tips: bigint; unitPrice: bigint | null; unitLimit: bigint | null };

type SolanaContext = {
  payer: string;
  owners: ReadonlySet<string>;
  wrappedSol: string;
  staticKeys: readonly string[];
  fees: SolanaFees;
};

const MAX_COMPUTE_UNITS = 1_400_000n;

function readU64(data: Uint8Array, offset: number, what: string): bigint {
  if (data.length < offset + 8) throw new Error(`solana ${what} instruction is truncated`);
  return Buffer.from(data).readBigUInt64LE(offset);
}

function readU32(data: Uint8Array, offset: number, what: string): bigint {
  if (data.length < offset + 4) throw new Error(`solana ${what} instruction is truncated`);
  return BigInt(Buffer.from(data).readUInt32LE(offset));
}

type InstructionRule = (ix: SolanaInstruction, context: SolanaContext) => void;

type ProgramRules = { discriminator: (data: Uint8Array) => string; rules: Readonly<Record<string, InstructionRule>> };

const firstByte = (data: Uint8Array) => (data.length === 0 ? "empty" : String(data[0]));

function account(ix: SolanaInstruction, index: number): string {
  const key = ix.accounts[index];
  if (!key) throw new Error("solana instruction account is not a static key");
  return key;
}

function ownedTokenAccount(destination: string, owners: Iterable<string>, mints: Iterable<string>): boolean {
  for (const owner of owners) {
    for (const mint of mints) {
      for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
        try {
          if (associatedTokenAddress(owner, mint, program) === destination) return true;
        } catch {
          continue;
        }
      }
    }
  }
  return false;
}

function systemTransfer(ix: SolanaInstruction, context: SolanaContext): void {
  if (account(ix, 0) !== context.payer) throw new Error("solana native transfer source is not the hot wallet");
  const destination = account(ix, 1);
  const tips = new Set<string>(JITO_TIP_ACCOUNTS);
  if (tips.has(destination)) {
    context.fees.tips += readU64(ix.data, 4, "native transfer");
    return;
  }
  if (!context.owners.has(destination) && destination !== context.wrappedSol) {
    throw new Error("solana native transfer destination is not allowlisted");
  }
}

function tokenTransfer(destinationIndex: number, mintIndex: number | null): InstructionRule {
  return (ix, context) => {
    const destination = account(ix, destinationIndex);
    if (context.owners.has(destination)) return;
    const mints = mintIndex === null ? [...context.staticKeys, ...SOLANA_QUOTE_MINTS] : [account(ix, mintIndex)];
    if (!ownedTokenAccount(destination, context.owners, mints)) throw new Error("solana token transfer destination is not allowlisted");
  };
}

function closeToPayer(ix: SolanaInstruction, context: SolanaContext): void {
  if (account(ix, 1) !== context.payer) throw new Error("solana close account destination is not the hot wallet");
}

function initializeForPayer(ix: SolanaInstruction, context: SolanaContext): void {
  if (ix.data.length < 33 || new PublicKey(ix.data.subarray(1, 33)).toBase58() !== context.payer) {
    throw new Error("solana token account owner is not the hot wallet");
  }
}

const TOKEN_RULES: ProgramRules = {
  discriminator: firstByte,
  rules: {
    "3": tokenTransfer(1, null),
    "9": closeToPayer,
    "12": tokenTransfer(2, 1),
    "17": () => {},
    "18": initializeForPayer,
  },
};

export const SHARED_ROUTE_SLOT = { authority: 2, source: 3, destination: 6, sourceMint: 7, destinationMint: 8, platformFee: 9 } as const;

function sharedAccountsRoute(ix: SolanaInstruction, context: SolanaContext): void {
  const slot = SHARED_ROUTE_SLOT;
  if (account(ix, slot.authority) !== context.payer) throw new Error("jupiter transfer authority is not the hot wallet");
  if (ix.accounts.some((key, position) => position !== slot.authority && key === context.payer)) {
    throw new Error("jupiter passes the hot wallet to an account other than the transfer authority");
  }
  if (!ix.accounts[slot.source]) throw new Error("jupiter source is not a static key");
  if (account(ix, slot.platformFee) !== JUPITER_PROGRAM_ID) throw new Error("jupiter platform fee account is set");
  const destination = account(ix, slot.destination);
  const mint = ix.accounts[slot.destinationMint];
  const mints = mint ? [mint] : SOLANA_QUOTE_MINTS;
  if (destination !== context.wrappedSol && !mints.some((candidate) => associatedTokenAddress(context.payer, candidate, TOKEN_PROGRAM) === destination)) {
    throw new Error("jupiter destination is not a hot wallet token account");
  }
}

const SOLANA_INSTRUCTION_TABLE: Readonly<Record<string, ProgramRules>> = {
  [SYSTEM_PROGRAM]: {
    discriminator: (data) => (data.length >= 4 ? String(Buffer.from(data).readUInt32LE(0)) : "short"),
    rules: { "2": systemTransfer },
  },
  [COMPUTE_BUDGET_PROGRAM]: {
    discriminator: firstByte,
    rules: {
      "2": (ix, context) => {
        context.fees.unitLimit = readU32(ix.data, 1, "compute unit limit");
      },
      "3": (ix, context) => {
        context.fees.unitPrice = readU64(ix.data, 1, "compute unit price");
      },
      "4": () => {},
    },
  },
  [TOKEN_PROGRAM]: TOKEN_RULES,
  [TOKEN_2022_PROGRAM]: TOKEN_RULES,
  [ATA_PROGRAM]: {
    discriminator: firstByte,
    rules: {
      "1": (ix, context) => {
        if (account(ix, 0) !== context.payer) throw new Error("associated account funder is not the hot wallet");
        if (!context.owners.has(account(ix, 2))) throw new Error("associated account owner is not allowlisted");
      },
    },
  },
  [JUPITER_PROGRAM_ID]: {
    discriminator: (data) => Buffer.from(data.subarray(0, 8)).toString("hex"),
    rules: {
      c1209b3341d69c81: sharedAccountsRoute,
    },
  },
};

type SolanaSigningInput = {
  message: SolanaMessage;
  expectedFeePayer: string;
  allowlist: readonly string[];
  withdrawAllowlist: readonly string[];
  maxTipLamports: number;
  maxPriorityLamports: number;
};

export function assertSolanaSigning(input: SolanaSigningInput): void {
  refusedOn("solana", () => checkSolanaSigning(input));
}

function checkSolanaSigning(input: SolanaSigningInput): void {
  const payer = input.expectedFeePayer;
  if (input.message.feePayer !== payer) throw new Error("solana fee payer is not the hot wallet");
  const allowed = new Set(input.allowlist);
  const context: SolanaContext = {
    payer,
    owners: new Set([payer, ...input.withdrawAllowlist]),
    wrappedSol: wrappedSolAccount(payer),
    staticKeys: input.message.staticKeys,
    fees: { tips: 0n, unitPrice: null, unitLimit: null },
  };
  for (const ix of input.message.instructions) {
    if (!allowed.has(ix.program)) throw new Error(`solana program is not allowlisted ${ix.program}`);
    const table = SOLANA_INSTRUCTION_TABLE[ix.program];
    if (!table) continue;
    const kind = table.discriminator(ix.data);
    const rule = table.rules[kind];
    if (!rule) throw new Error(`solana instruction is not allowed ${ix.program} ${kind}`);
    rule(ix, context);
  }
  const { tips, unitPrice, unitLimit } = context.fees;
  if (tips > BigInt(input.maxTipLamports)) throw new Error("solana jito tip exceeds the signing policy");
  const priority = unitPrice === null ? 0n : (unitPrice * (unitLimit ?? MAX_COMPUTE_UNITS) + 999_999n) / 1_000_000n;
  if (priority + tips > BigInt(input.maxPriorityLamports)) throw new Error("solana priority fee exceeds the signing policy");
}

import { outputTerms, verified, type Market, type Observation } from "./signing-policy/output-review.js";

export function reviewLifiOutput(input: EvmSigningInput, now: number, maxAge: number,
  independent: (market: Market) => Observation | null): void {
  assertEvmSigning(input);
  const terms = input.purpose === "swap" && outputTerms(input.chainId, input.value, input.data);
  const observation = terms && independent(terms.market);
  if (!terms || !observation || !verified(terms.market, terms.minimum, observation, now, maxAge)) {
    throw new Error("independent LI.FI output check failed");
  }
}

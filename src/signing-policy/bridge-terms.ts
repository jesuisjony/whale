import { decodeAbiParameters, decodeFunctionData, encodeFunctionData, pad, parseAbi, parseAbiParameters, toFunctionSelector, zeroAddress, zeroHash, type Hex } from "viem";
import { chainByEvmId } from "../chains.js";
import { mayanDelivery } from "./bridge-mayan.js";
export { SWIFT_ABI } from "./bridge-mayan.js";
import { BRIDGE_TOKENS, SOLANA_CHAIN_ID, bridgePair, meetsBridgeFloor, withinPar } from "./bridge-tokens.js";
import { evmAddress, lifiStepRefusal, MAX_U128, type LifiStep } from "./lifi-steps.js";

export type ExecutableBridge = "lifi" | "across";

const LIFI_DIAMOND = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE";
export const BRIDGE_CONTRACTS: Readonly<Record<number, Readonly<Record<ExecutableBridge, string>>>> = {
  1: { lifi: LIFI_DIAMOND, across: "0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5" },
  10: { lifi: LIFI_DIAMOND, across: "0x6f26Bf09B1C792e3228e5467807a900A503c0281" },
  137: { lifi: LIFI_DIAMOND, across: "0x9295ee1d8C5b022Be115A2AD3c30C72E34e7F096" },
  4663: { lifi: LIFI_DIAMOND, across: "0xD29C85F15DF544bA632C9E25829fd29d767d7978" },
  59144: { lifi: LIFI_DIAMOND, across: "0x7E63A5f1a8F0B4d0934B2f2327DAED3F6bb2ee75" },
  8453: { lifi: LIFI_DIAMOND, across: "0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64" },
  42161: { lifi: LIFI_DIAMOND, across: "0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A" },
};

const BRIDGE_DATA =
  "(bytes32 transactionId, string bridge, string integrator, address referrer, address sendingAssetId, address receiver, uint256 minAmount, uint256 destinationChainId, bool hasSourceSwaps, bool hasDestinationCall)";
const LIFI_SWAP_DATA = "(address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit)";
const ACROSS_V4_DATA =
  "(bytes32 receiverAddress, bytes32 refundAddress, bytes32 sendingAssetId, bytes32 receivingAssetId, uint256 outputAmount, uint128 outputAmountMultiplier, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)";

export const LIFI_ACROSS_ABI = parseAbi([
  `function startBridgeTokensViaAcrossV4(${BRIDGE_DATA} _bridgeData, ${ACROSS_V4_DATA} _acrossData) payable`,
  `function swapAndStartBridgeTokensViaAcrossV4(${BRIDGE_DATA} _bridgeData, ${LIFI_SWAP_DATA}[] _swapData, ${ACROSS_V4_DATA} _acrossData) payable`,
] as const);

const MAYAN_FIELDS = "bytes32 nonEVMReceiver, address mayanProtocol, bytes protocolData, address swapProtocol, bytes swapData, address middleToken, uint256 minMiddleAmount, address refundRecipient";
export const LIFI_MAYAN_ABI = parseAbi([
  `function startBridgeTokensViaMayan(${BRIDGE_DATA} _bridgeData, (${MAYAN_FIELDS}, uint256 mayanAmountIn) _mayanData) payable`,
  `function swapAndStartBridgeTokensViaMayan(${BRIDGE_DATA} _bridgeData, ${LIFI_SWAP_DATA}[] _swapData, (${MAYAN_FIELDS}, uint256 mayanAmountIn) _mayanData) payable`,
  `function startBridgeTokensViaMayan(${BRIDGE_DATA} _bridgeData, (${MAYAN_FIELDS}) _mayanData) payable`,
  `function swapAndStartBridgeTokensViaMayan(${BRIDGE_DATA} _bridgeData, ${LIFI_SWAP_DATA}[] _swapData, (${MAYAN_FIELDS}) _mayanData) payable`,
]);

const BRIDGE_WORDS =
  "(bytes32 transactionId, string bridge, string integrator, address referrer, bytes32 sendingAssetId, bytes32 receiver, uint256 minAmount, uint256 destinationChainId, bool hasSourceSwaps, bool hasDestinationCall)";
const LIFI_SWAP_WORDS = "(bytes32 callTo, bytes32 approveTo, bytes32 sendingAssetId, bytes32 receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit)";
const LIFI_START_ARGS = parseAbiParameters(`${BRIDGE_WORDS} _bridgeData, ${ACROSS_V4_DATA} _acrossData`);
const LIFI_SWAP_AND_START_ARGS = parseAbiParameters(`${BRIDGE_WORDS} _bridgeData, ${LIFI_SWAP_WORDS}[] _swapData, ${ACROSS_V4_DATA} _acrossData`);
const [LIFI_START, LIFI_SWAP_AND_START] = LIFI_ACROSS_ABI.map((item) => toFunctionSelector(item));

export const ACROSS_SPOKE_POOL_ABI = parseAbi([
  "function deposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message) payable",
] as const);

export type BridgeTerms = {
  provider: ExecutableBridge;
  destinationChainId: bigint;
  recipient: string;
  refund: string;
  charge: { token: string; amount: bigint };
  inputToken: string;
  outputToken: string;
  minOutput: bigint;
  outputMultiplier: bigint | null;
  refundCost?: { amount: bigint; fees: bigint };
  exclusiveRelayer: Hex;
  exclusivity: number;
  destinationCall: boolean;
  steps: readonly LifiStep[];
};

function decoded<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

const PAR = 10n ** 18n;

type LifiSwap = LifiStep & { receivingAssetId: string; requiresDeposit: boolean };
type SwapWords = { callTo: Hex; approveTo: Hex; sendingAssetId: Hex; receivingAssetId: Hex; fromAmount: bigint; callData: Hex; requiresDeposit: boolean };

function lifiSwap(swap: SwapWords): LifiSwap | null {
  const [callTo, approveTo, sendingAssetId, receivingAssetId] = [swap.callTo, swap.approveTo, swap.sendingAssetId, swap.receivingAssetId].map(evmAddress);
  if (!callTo || !approveTo || !sendingAssetId || !receivingAssetId || swap.fromAmount > MAX_U128) return null;
  return { callTo, approveTo, sendingAssetId, receivingAssetId, fromAmount: swap.fromAmount, callData: swap.callData, requiresDeposit: swap.requiresDeposit };
}

function swapCharge(swaps: readonly LifiSwap[], sending: string): { token: string; amount: bigint } | null {
  const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
  const last = swaps.at(-1);
  const pulled = swaps.filter((swap) => swap.requiresDeposit);
  const token = pulled[0]?.sendingAssetId;
  if (!last || !same(last.receivingAssetId, sending) || !token || pulled.some((swap) => !same(swap.sendingAssetId, token))) return null;
  if (token === zeroAddress && (pulled.length !== 1 || !swaps[0].requiresDeposit || swaps.some((step) => step.sendingAssetId !== zeroAddress || step.fromAmount > swaps[0].fromAmount))) return null;
  const amount = pulled.reduce((sum, swap) => sum + swap.fromAmount, 0n);
  return amount <= MAX_U128 ? { token, amount } : null;
}

function atMultiplier(amount: bigint, multiplier: bigint): bigint | null {
  const whole = (amount / PAR) * multiplier;
  const part = (amount % PAR) * multiplier;
  const out = whole + part / PAR;
  return [whole, part, out].every((value) => value <= MAX_U128) ? out : null;
}

function lifiCall(data: Hex) {
  const selector = data.slice(0, 10).toLowerCase();
  const args: Hex = `0x${data.slice(10)}`;
  if (selector === LIFI_START) {
    return decoded(() => {
      const [bridge, across] = decodeAbiParameters(LIFI_START_ARGS, args);
      return { start: true, bridge, swaps: [] as readonly SwapWords[], across };
    });
  }
  if (selector !== LIFI_SWAP_AND_START) return null;
  return decoded(() => {
    const [bridge, swaps, across] = decodeAbiParameters(LIFI_SWAP_AND_START_ARGS, args);
    return { start: false, bridge, swaps: swaps as readonly SwapWords[], across };
  });
}

function mayanTerms(data: Hex, chainId: number): BridgeTerms | null {
  const call = decodeFunctionData({ abi: LIFI_MAYAN_ABI, data });
  if (encodeFunctionData({ abi: LIFI_MAYAN_ABI, ...call }) !== data.toLowerCase()) return null;
  const [bridge] = call.args;
  const swap = call.functionName === "swapAndStartBridgeTokensViaMayan";
  if (bridge.hasSourceSwaps !== swap || bridge.minAmount === 0n || bridge.minAmount > MAX_U128 || bridge.destinationChainId > MAX_U128) return null;
  const steps = swap ? call.args[1] : [];
  const mayan = swap ? call.args[2] : call.args[1];
  const sending = bridge.sendingAssetId.toLowerCase();
  const charge = swap ? swapCharge(steps, sending) : { token: sending, amount: bridge.minAmount };
  if (!charge || steps.some((step) => step.fromAmount > MAX_U128)) return null;
  const amount = swap && "mayanAmountIn" in mayan ? mayan.mayanAmountIn : bridge.minAmount;
  if (typeof amount !== "bigint") return null;
  if (chainId && sending !== zeroAddress && sending !== BRIDGE_TOKENS.USDC[chainId]?.address.toLowerCase()) return null;
  if (charge.token === zeroAddress) {
    if (!BRIDGE_TOKENS.ETH[chainId]) return null;
  } else if (charge.token.toLowerCase() !== sending) return null;
  if (charge.token.toLowerCase() === sending && amount > charge.amount) return null;
  const delivery = mayanDelivery(mayan, bridge.destinationChainId, bridge.receiver.toLowerCase(), sending, amount);
  if (!delivery) return null;
  return {
    provider: "lifi", destinationChainId: bridge.destinationChainId, ...delivery, charge, inputToken: charge.token,
    outputMultiplier: null, exclusiveRelayer: zeroHash, exclusivity: 0, destinationCall: bridge.hasDestinationCall, steps,
  };
}

function wrappedEther(chainId: number, token: string): boolean {
  return Boolean(BRIDGE_TOKENS.ETH[chainId]) && BRIDGE_TOKENS.WETH[chainId]?.address.toLowerCase() === token.toLowerCase();
}

function lifiTerms(data: Hex, chainId: number): BridgeTerms | null {
  const call = lifiCall(data);
  if (!call) return null;
  const { start, bridge, across } = call;
  const amounts = [bridge.minAmount, bridge.destinationChainId, across.outputAmountMultiplier, ...(start ? [across.outputAmount] : [])];
  if (amounts.some((amount) => amount > MAX_U128)) return null;
  const swaps = call.swaps.map(lifiSwap);
  const steps = swaps.filter((swap) => swap !== null);
  const sending = evmAddress(bridge.sendingAssetId);
  const recipient = evmAddress(bridge.receiver);
  const refund = evmAddress(across.refundAddress);
  const outputToken = evmAddress(across.receivingAssetId);
  if (!sending || !recipient || !refund || !outputToken || steps.length !== swaps.length) return null;
  const input = evmAddress(across.sendingAssetId);
  if (!input || evmAddress(across.receiverAddress) !== recipient) return null;
  if (input !== sending && !(sending === zeroAddress && wrappedEther(chainId, input))) return null;
  const charge = start ? { token: sending, amount: bridge.minAmount } : swapCharge(steps, sending);
  const minOutput = start ? across.outputAmount : atMultiplier(bridge.minAmount, across.outputAmountMultiplier);
  if (!charge || minOutput === null) return null;
  const destinationCall = bridge.hasDestinationCall || across.message !== "0x";
  const exclusive = { exclusiveRelayer: across.exclusiveRelayer, exclusivity: across.exclusivityParameter };
  return { provider: "lifi", destinationChainId: bridge.destinationChainId, recipient, refund, charge, inputToken: sending, outputToken, minOutput, outputMultiplier: across.outputAmountMultiplier, ...exclusive, destinationCall, steps };
}

function acrossTerms(data: Hex): BridgeTerms | null {
  const call = decoded(() => decodeFunctionData({ abi: ACROSS_SPOKE_POOL_ABI, data }));
  if (!call) return null;
  const [depositor, recipientWord, inputToken, outputWord, inputAmount, outputAmount, destinationChainId, exclusiveRelayer, , , exclusivity, message] = call.args;
  const recipient = evmAddress(recipientWord);
  const refund = evmAddress(depositor);
  const token = evmAddress(inputToken);
  const outputToken = evmAddress(outputWord);
  if (!recipient || !refund || !token || !outputToken || [inputAmount, outputAmount, destinationChainId].some((amount) => amount > MAX_U128)) return null;
  const charge = { token, amount: inputAmount };
  return { provider: "across", destinationChainId, recipient, refund, charge, inputToken: token, outputToken, minOutput: outputAmount, outputMultiplier: null, exclusiveRelayer, exclusivity, destinationCall: message !== "0x", steps: [] };
}

export function openAcrossDeposit(data: Hex): Hex | null {
  const call = decoded(() => decodeFunctionData({ abi: ACROSS_SPOKE_POOL_ABI, data }));
  if (!call) return null;
  const [depositor, recipient, inputToken, outputToken, inputAmount, outputAmount, destinationChainId, , quoteTimestamp, fillDeadline, , message] = call.args;
  const args = [depositor, recipient, inputToken, outputToken, inputAmount, outputAmount, destinationChainId, pad("0x", { size: 32 }), quoteTimestamp, fillDeadline, 0, message] as const;
  return encodeFunctionData({ abi: ACROSS_SPOKE_POOL_ABI, functionName: "deposit", args });
}

export function bridgeTerms(data: Hex, chainId = 0, value = 0n): BridgeTerms | null {
  const terms = lifiTerms(data, chainId) ?? acrossTerms(data);
  if (!terms) return decoded(() => mayanTerms(data, chainId));
  if (terms.destinationChainId === BigInt(SOLANA_CHAIN_ID) || terms.outputToken === zeroAddress) return null;
  if (terms.provider === "across" && terms.inputToken === zeroAddress) return null;
  if (terms.provider === "across" && value > 0n && wrappedEther(chainId, terms.inputToken)) {
    terms.inputToken = zeroAddress;
    terms.charge.token = zeroAddress;
  }
  if (terms.inputToken === zeroAddress) {
    if (!BRIDGE_TOKENS.ETH[chainId] || !wrappedEther(Number(terms.destinationChainId), terms.outputToken)) return null;
    terms.outputToken = zeroAddress;
  }
  return terms;
}

export type BridgeCheck = {
  chainId: number;
  to: string;
  data: Hex;
  value: bigint;
  owner: string;
  allowlist: readonly string[];
  charge?: { token: string; amount: bigint };
  chainIds: readonly number[];
  maxFeeBps: number | undefined;
  minBridgeOutput?: bigint;
};

function chainLabel(chainId: bigint | number): string {
  if (Number(chainId) === SOLANA_CHAIN_ID) return "solana";
  return `${chainByEvmId(Number(chainId))?.key ?? "unknown"} (chain id ${chainId})`;
}

export function bridgeSpenders(chainId: number): string[] {
  return Object.values(BRIDGE_CONTRACTS[chainId] ?? {});
}

export function checkBridge(input: BridgeCheck): void {
  const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
  const terms = bridgeTerms(input.data, input.chainId, input.value);
  if (!terms) throw new Error("bridge calldata is not a call the signing policy decodes");
  if (terms.charge.token === zeroAddress) {
    if (input.value <= 0n || input.value !== terms.charge.amount) throw new Error("native bridge value differs from the deposit");
  } else if (input.value !== 0n) throw new Error("bridge must not attach native value");
  const contract = BRIDGE_CONTRACTS[input.chainId]?.[terms.provider];
  if (!contract || !same(contract, input.to)) throw new Error(`bridge contract is not the verified ${terms.provider} contract for ${chainLabel(input.chainId)}`);
  const destination = terms.destinationChainId;
  if (destination === BigInt(input.chainId) || !input.chainIds.some((id) => BigInt(id) === destination)) {
    throw new Error(`bridge destination chain ${destination} is not in the signing policy`);
  }
  const allowed = destination === BigInt(SOLANA_CHAIN_ID)
    ? input.allowlist.includes(terms.recipient)
    : same(terms.recipient, input.owner) || input.allowlist.some((item) => same(item, terms.recipient));
  if (!allowed) {
    throw new Error(`bridge recipient ${terms.recipient} on ${chainLabel(destination)} is not this wallet or an allowlisted destination`);
  }
  if (!same(terms.refund, input.owner)) throw new Error("bridge refund address is not this wallet");
  if (terms.destinationCall) throw new Error("bridge runs a call on the destination chain");
  if (!input.charge) throw new Error("bridge has no reserved charge");
  if (!same(terms.charge.token, input.charge.token) || terms.charge.amount !== input.charge.amount) {
    throw new Error(`bridge charges ${terms.charge.amount} of ${terms.charge.token.toLowerCase()}, not the ${input.charge.amount} reserved`);
  }
  if (BigInt(terms.exclusiveRelayer) !== 0n || terms.exclusivity !== 0) throw new Error("bridge names an exclusive relayer");
  const stepRefusal = terms.steps.length > 0 ? lifiStepRefusal(input.chainId, terms.steps, terms.charge) : null;
  if (stepRefusal) throw new Error(stepRefusal);
  const pair = same(terms.inputToken, terms.charge.token) ? bridgePair(input.chainId, terms.inputToken, Number(destination), terms.outputToken) : null;
  if (!pair) throw new Error(`bridge sends ${terms.inputToken.toLowerCase()} and delivers ${terms.outputToken.toLowerCase()} on ${chainLabel(destination)}, a pair the bridge token table does not list`);
  if (terms.outputMultiplier !== null && !withinPar(pair, terms.outputMultiplier)) throw new Error(`bridge output multiplier ${terms.outputMultiplier} is above par for ${pair.symbol}`);
  const { maxFeeBps } = input;
  if (pair.crossAsset && (!input.minBridgeOutput || input.minBridgeOutput <= 0n)) throw new Error("cross-asset bridge has no priced minimum output");
  if (input.minBridgeOutput !== undefined && terms.minOutput < input.minBridgeOutput) throw new Error("bridge delivers less than the required minimum output");
  if (maxFeeBps === undefined) return;
  if (!Number.isInteger(maxFeeBps) || maxFeeBps < 0 || maxFeeBps > 10_000) throw new Error("bridge fee cap in the signing policy is not a whole number of bps from 0 to 10000");
  const cost = terms.refundCost;
  if (cost && cost.fees * 10_000n > cost.amount * BigInt(maxFeeBps)) throw new Error("Swift cancellation and refund fees exceed the bridge fee cap");
  if (pair.crossAsset) return;
  const floor = meetsBridgeFloor(pair, terms.charge.amount, terms.minOutput, maxFeeBps);
  if (floor === null) throw new Error("bridge amounts overflow the bridge fee check");
  if (!floor) {
    throw new Error(`bridge delivers at least ${terms.minOutput} ${pair.symbol} for ${terms.charge.amount}, under the ${maxFeeBps} bps bridge fee cap`);
  }
}

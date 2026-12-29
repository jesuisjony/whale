import bs58 from "bs58";
import { decodeFunctionData, encodeFunctionData, hexToBytes, parseAbi, zeroAddress, zeroHash, type Hex } from "viem";
import { BRIDGE_TOKENS, SOLANA_CHAIN_ID } from "./bridge-tokens.js";
import { evmAddress, MAX_U128 } from "./lifi-steps.js";

const SWIFT_V1 = "0xc38e4e6a15593f908255214653d3d947ca1c2338";
const SWIFT_V2 = "0x40ffe85a28dc9993541449464d7529a922142960";
const NON_EVM_ADDRESS = "0x11f111f111f111f111f111f111f111f111f111f1";
const WORMHOLE_IDS: Readonly<Record<number, number>> = {
  [SOLANA_CHAIN_ID]: 1, 1: 2, 56: 4, 137: 5, 42161: 23, 10: 24, 8453: 30, 59144: 38, 143: 48, 4663: 72,
};

const ORDER_V1 = "(bytes32 trader, bytes32 tokenOut, uint64 minAmountOut, uint64 gasDrop, uint64 cancelFee, uint64 refundFee, uint64 deadline, bytes32 destAddr, uint16 destChainId, bytes32 referrerAddr, uint8 referrerBps, uint8 auctionMode, bytes32 random)";
const ORDER_V2 = "(uint8 payloadType, bytes32 trader, bytes32 destAddr, uint16 destChainId, bytes32 referrerAddr, bytes32 tokenOut, uint64 minAmountOut, uint64 gasDrop, uint64 cancelFee, uint64 refundFee, uint64 deadline, uint8 referrerBps, uint8 auctionMode, bytes32 random)";
export const SWIFT_ABI = parseAbi([
  `function createOrderWithToken(address tokenIn, uint256 amountIn, ${ORDER_V2} params, bytes customPayload)`,
  `function createOrderWithToken(address tokenIn, uint256 amountIn, ${ORDER_V1} params)`,
  `function createOrderWithEth(${ORDER_V1} params)`,
]);

function swiftOrder(data: Hex, protocol: string, sending: string, amount: bigint) {
  const call = decodeFunctionData({ abi: SWIFT_ABI, data });
  if (encodeFunctionData({ abi: SWIFT_ABI, ...call }) !== data.toLowerCase()) return null;
  if (call.functionName === "createOrderWithEth") return sending === zeroAddress && protocol === SWIFT_V1 ? call.args[0] : null;
  const [token, input, order, payload] = call.args;
  if (token.toLowerCase() !== sending || input !== amount) return null;
  if ("payloadType" in order) return protocol === SWIFT_V2 && order.payloadType === 1 && payload === "0x" ? order : null;
  return protocol === SWIFT_V1 && sending !== zeroAddress ? order : null;
}

type MayanData = {
  nonEVMReceiver: Hex;
  mayanProtocol: Hex;
  protocolData: Hex;
  swapProtocol: Hex;
  swapData: Hex;
  middleToken: Hex;
  minMiddleAmount: bigint;
  refundRecipient: Hex;
};

export function mayanDelivery(mayan: MayanData, destination: bigint, receiver: string, sending: string, amount: bigint) {
  if (mayan.swapProtocol !== zeroAddress || mayan.swapData !== "0x" || mayan.middleToken !== zeroAddress || mayan.minMiddleAmount !== 0n) return null;
  const chainId = Number(destination);
  const solana = chainId === SOLANA_CHAIN_ID;
  const refund = mayan.refundRecipient.toLowerCase();
  const unit = sending === zeroAddress ? 10n ** 10n : 1n;
  const normalized = amount - amount % unit;
  if (normalized <= 0n || amount > MAX_U128) return null;
  const order = swiftOrder(mayan.protocolData, mayan.mayanProtocol.toLowerCase(), sending, normalized);
  if (!order || order.destChainId !== WORMHOLE_IDS[chainId] || evmAddress(order.trader) !== refund || order.minAmountOut === 0n) return null;
  if (solana) {
    if (receiver !== NON_EVM_ADDRESS || mayan.nonEVMReceiver === zeroHash || order.destAddr !== mayan.nonEVMReceiver) return null;
  } else if ((mayan.nonEVMReceiver !== zeroHash && mayan.nonEVMReceiver !== order.destAddr) || evmAddress(order.destAddr) !== receiver || receiver === NON_EVM_ADDRESS) return null;
  const recipient = solana ? bs58.encode(hexToBytes(order.destAddr)) : receiver;
  const native = order.tokenOut === zeroHash;
  const output = BRIDGE_TOKENS[solana && native ? "SOL" : "USDC"][chainId];
  if (!native && (!solana || bs58.encode(hexToBytes(order.tokenOut)) !== output.address)) return null;
  const outputToken = solana ? output.address : zeroAddress;
  const decimals = solana ? output.decimals : 18;
  const minOutput = order.minAmountOut * 10n ** BigInt(Math.max(0, decimals - 8));
  const refundCost = { amount: normalized / unit, fees: order.cancelFee + order.refundFee };
  if (refundCost.fees >= refundCost.amount) return null;
  return { recipient, refund, outputToken, minOutput, refundCost };
}

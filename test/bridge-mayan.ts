import bs58 from "bs58";
import { bytesToHex, encodeFunctionData, pad, zeroAddress, zeroHash, type Hex } from "viem";
import { LIFI_MAYAN_ABI, SWIFT_ABI } from "../src/signing-policy/bridge-terms.js";
import { BRIDGE_TOKENS, SOLANA_CHAIN_ID } from "../src/signing-policy/bridge-tokens.js";

type MayanOrder = {
  owner: string;
  recipient: string;
  destination: number;
  amount: bigint;
  output: bigint;
  solanaUsdc?: boolean;
  nativeInput?: boolean;
  refund?: string;
  nonEVMReceiver?: Hex;
  trader?: string;
  protocol?: Hex;
  wormholeId?: number;
  tokenOut?: Hex;
  inputAmount?: bigint;
  payload?: Hex;
  cancelFee?: bigint;
  refundFee?: bigint;
};

const chains: Record<number, number> = { 1: 2, 10: 24, 56: 4, 137: 5, 143: 48, 42161: 23, 59144: 38, 4663: 72, [SOLANA_CHAIN_ID]: 1 };

export function mayanCall(input: MayanOrder): Hex {
  const solana = input.destination === SOLANA_CHAIN_ID;
  const destination = solana ? bytesToHex(bs58.decode(input.recipient)) : pad(input.recipient as Hex);
  const token = input.nativeInput ? zeroAddress : BRIDGE_TOKENS.USDC[8453].address as Hex;
  const bridge = {
    transactionId: zeroHash, bridge: "mayan", integrator: "", referrer: zeroAddress, sendingAssetId: token,
    receiver: (solana ? "0x11f111f111f111f111f111f111f111f111f111f1" : input.recipient) as Hex,
    minAmount: input.amount, destinationChainId: BigInt(input.destination), hasSourceSwaps: false, hasDestinationCall: false,
  };
  const order = {
    payloadType: 1, trader: pad((input.trader ?? input.owner) as Hex), destAddr: destination,
    destChainId: input.wormholeId ?? chains[input.destination], referrerAddr: zeroHash,
    tokenOut: input.tokenOut ?? (input.solanaUsdc ? bytesToHex(bs58.decode(BRIDGE_TOKENS.USDC[SOLANA_CHAIN_ID].address)) : zeroHash),
    minAmountOut: input.output / (input.solanaUsdc ? 1n : solana ? 10n : 10n ** 10n),
    gasDrop: 0n, cancelFee: input.cancelFee ?? 0n, refundFee: input.refundFee ?? 0n, deadline: 4_000_000_000n, referrerBps: 0, auctionMode: 1, random: zeroHash,
  };
  const mayan = {
    nonEVMReceiver: input.nonEVMReceiver ?? destination,
    mayanProtocol: input.protocol ?? "0x40ffe85a28dc9993541449464d7529a922142960" as Hex,
    protocolData: encodeFunctionData({ abi: SWIFT_ABI, functionName: "createOrderWithToken", args: [token, input.inputAmount ?? input.amount, order, input.payload ?? "0x"] }),
    swapProtocol: zeroAddress, swapData: "0x" as Hex, middleToken: zeroAddress, minMiddleAmount: 0n,
    refundRecipient: (input.refund ?? input.owner) as Hex, mayanAmountIn: input.amount,
  };
  return encodeFunctionData({ abi: [LIFI_MAYAN_ABI[0]], functionName: "startBridgeTokensViaMayan", args: [bridge, mayan] });
}

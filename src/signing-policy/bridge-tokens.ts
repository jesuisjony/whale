import { zeroAddress } from "viem";

export const SOLANA_CHAIN_ID = 1151111081099710;
const native = { address: zeroAddress, decimals: 18 };

export type BridgeToken = { address: string; decimals: number };

export const BRIDGE_TOKENS: Readonly<Record<string, Readonly<Record<number, BridgeToken>>>> = {
  ETH: { 1: native, 10: native, 4663: native, 8453: native, 42161: native, 59144: native },
  BNB: { 56: native },
  POL: { 137: native },
  MON: { 143: native },
  SOL: { [SOLANA_CHAIN_ID]: { address: "So11111111111111111111111111111111111111112", decimals: 9 } },
  USDC: {
    [SOLANA_CHAIN_ID]: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
    59144: { address: "0x176211869cA2b568f2A7D4EE941E073a821EE1ff", decimals: 6 },
    1: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6 },
    10: { address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", decimals: 6 },
    137: { address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6 },
    143: { address: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603", decimals: 6 },
    8453: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
    42161: { address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6 },
  },
  USDT: {
    1: { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6 },
    10: { address: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", decimals: 6 },
    137: { address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6 },
    8453: { address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", decimals: 6 },
    42161: { address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", decimals: 6 },
  },
  WETH: {
    4663: { address: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", decimals: 18 },
    59144: { address: "0xe5d7c2a44ffddf6b295a15c148167daaaf5cf34f", decimals: 18 },
    1: { address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", decimals: 18 },
    10: { address: "0x4200000000000000000000000000000000000006", decimals: 18 },
    137: { address: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619", decimals: 18 },
    8453: { address: "0x4200000000000000000000000000000000000006", decimals: 18 },
    42161: { address: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", decimals: 18 },
  },
};

export type BridgePair = { symbol: string; input: BridgeToken; output: BridgeToken; crossAsset: boolean };

function listedToken(chain: number, address: string) {
  for (const [symbol, byChain] of Object.entries(BRIDGE_TOKENS)) {
    const token = byChain[chain];
    if (token && (chain === SOLANA_CHAIN_ID ? token.address === address : token.address.toLowerCase() === address.toLowerCase())) return { symbol, token };
  }
  return null;
}

export function bridgePair(sourceChainId: number, inputToken: string, destinationChainId: number, outputToken: string): BridgePair | null {
  const source = listedToken(sourceChainId, inputToken);
  const target = listedToken(destinationChainId, outputToken);
  if (!source || !target) return null;
  const crossAsset = source.symbol !== target.symbol;
  if (crossAsset && (!["USDC", "ETH"].includes(source.symbol) || !["ETH", "POL", "MON", "BNB", "SOL"].includes(target.symbol))) return null;
  return { symbol: target.symbol, input: source.token, output: target.token, crossAsset };
}

const MAX_U128 = 2n ** 128n - 1n;

export function meetsBridgeFloor(pair: BridgePair, charged: bigint, minOutput: bigint, maxFeeBps: number): boolean | null {
  if (pair.crossAsset) return null;
  const common = Math.max(pair.input.decimals, pair.output.decimals);
  const scaled = (amount: bigint, decimals: number, factor: bigint) => {
    const widened = amount * 10n ** BigInt(common - decimals);
    return widened <= MAX_U128 && widened * factor <= MAX_U128 ? widened * factor : null;
  };
  const received = scaled(minOutput, pair.output.decimals, 10_000n);
  const floor = scaled(charged, pair.input.decimals, BigInt(10_000 - maxFeeBps));
  return received === null || floor === null ? null : received >= floor;
}

const PAR = 10n ** 18n;

export function withinPar(pair: BridgePair, multiplier: bigint): boolean {
  return multiplier * 10n ** BigInt(pair.input.decimals) <= PAR * 10n ** BigInt(pair.output.decimals);
}

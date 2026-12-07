import { BITCOIN_NETWORKS, destinationScript, type BitcoinNetwork, type Script } from "../bitcoin/wallet.js";

export type BitcoinConfig = {
  readonly network: BitcoinNetwork;
  readonly esploraUrl: string;
  readonly maxFeeSats: bigint | null;
  readonly maxFeeRate: number | null;
  readonly maxInputs: number | null;
  readonly destinations: readonly Script[];
};

export const ESPLORA_DEFAULTS: Readonly<Record<BitcoinNetwork, string | null>> = {
  bitcoin: "https://mempool.space/api",
  testnet: "https://mempool.space/testnet/api",
  signet: "https://mempool.space/signet/api",
  regtest: null,
};

const ALL_SATS = 2_100_000_000_000_000n;
const INPUT_CEILING = 100;

function positive(env: NodeJS.ProcessEnv, name: string, integer: boolean): number | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!(Number.isFinite(value) && value > 0) || (integer && !Number.isSafeInteger(value))) throw new Error(`${name} must be a positive ${integer ? "integer" : "number"}`);
  return value;
}

export function bitcoinConfig(env: NodeJS.ProcessEnv): BitcoinConfig | null {
  const network = env.BITCOIN_NETWORK?.trim();
  if (!network) return null;
  if (!BITCOIN_NETWORKS.includes(network as BitcoinNetwork)) throw new Error(`BITCOIN_NETWORK must be one of ${BITCOIN_NETWORKS.join(", ")}`);
  const chosen = network as BitcoinNetwork;
  const esploraUrl = env.BITCOIN_ESPLORA_URL?.trim() || ESPLORA_DEFAULTS[chosen];
  if (!esploraUrl) throw new Error(`BITCOIN_NETWORK=${chosen} needs BITCOIN_ESPLORA_URL`);
  if (!/^https?:$/.test(new URL(esploraUrl).protocol)) throw new Error("BITCOIN_ESPLORA_URL must be an http or https URL");
  const maxInputs = positive(env, "BITCOIN_MAX_INPUTS", true);
  if (maxInputs !== null && maxInputs > INPUT_CEILING) throw new Error("BITCOIN_MAX_INPUTS must be at most 100");
  const destinations = (env.BITCOIN_WITHDRAW_ADDRESSES ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((address) => {
      const script = destinationScript(address, chosen);
      if (!script) throw new Error(`BITCOIN_WITHDRAW_ADDRESSES has ${address}, which is not a ${chosen} address`);
      return script;
    });
  const maxFeeSats = positive(env, "BITCOIN_MAX_FEE_SATS", true);
  return {
    network: chosen,
    esploraUrl,
    maxFeeSats: maxFeeSats === null ? null : BigInt(maxFeeSats),
    maxFeeRate: positive(env, "BITCOIN_MAX_FEE_RATE", false),
    maxInputs,
    destinations,
  };
}

export type BitcoinLimits = { readonly maxFeeSats: bigint; readonly maxFeeRate: number; readonly maxInputs: number };


export function bitcoinLimits(bitcoin: BitcoinConfig): BitcoinLimits {
  const { maxFeeSats, maxFeeRate, maxInputs } = bitcoin;
  return { maxFeeSats: maxFeeSats ?? ALL_SATS, maxFeeRate: maxFeeRate ?? Number.POSITIVE_INFINITY, maxInputs: maxInputs ?? INPUT_CEILING };
}

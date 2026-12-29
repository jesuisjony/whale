import type { z } from "zod";
import { binancePerpDepsFromConfig, parseBinancePerp, runBinancePerp } from "../binance-futures/tool.js";
import { loadEnvConfig } from "../config.js";
import type { hostedBinanceArgs } from "../hosted-binance.js";

export async function hostedBinance(input: z.infer<typeof hostedBinanceArgs>, walletId: string, env = process.env): Promise<unknown> {
  const request = parseBinancePerp(input);
  const privateRead = !("mode" in request) && request.action !== "exchange_info" && request.action !== "mark_price";
  if (privateRead && env.BINANCE_FUTURES_WALLET_ID !== walletId) {
    return { kind: "binance_perp", action: request.action, status: "skipped", broadcast: false, reason: "Binance credentials are not configured for this wallet" };
  }
  const config = loadEnvConfig({
    ...env,
    WHALE_BROADCAST: "false",
    BINANCE_FUTURES_API_KEY: privateRead ? env.BINANCE_FUTURES_API_KEY : undefined,
    BINANCE_FUTURES_API_SECRET: privateRead ? env.BINANCE_FUTURES_API_SECRET : undefined,
  });
  return runBinancePerp(request, binancePerpDepsFromConfig(config));
}

import { z } from "zod";
import { parseBinancePerp } from "./binance-futures/parse.js";
import { binancePerpInputSchema } from "./binance-futures/types.js";

export const hostedBinanceArgs = binancePerpInputSchema
  .extend({ mode: z.enum(["dry_run", "paper"]).default("dry_run") })
  .superRefine((input, ctx) => {
    try {
      parseBinancePerp(input);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "invalid Binance request" });
    }
  });

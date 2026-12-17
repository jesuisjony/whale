import { pathToFileURL } from "node:url";
import { QUOTE_ASSETS } from "../src/chains.ts";

const positive = value => typeof value === "string" && /^[1-9]\d*$/.test(value);
const nonempty = value => Array.isArray(value) && value.length > 0;
const asset = (network, symbol) => QUOTE_ASSETS[network].find(token => token.symbol === symbol).address;

export async function inspect(get, input) {
  const results = {};
  async function check(name, url, validate, body) {
    try {
      const response = await get(url, {
        redirect: "error", signal: AbortSignal.timeout(15000),
        ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        results[name] = "http-" + response.status;
        return;
      }
      const raw = await response.text();
      results[name] = validate(name.endsWith("-shell") ? raw : JSON.parse(raw)) ? "passed" : "mismatch";
    } catch {
      results[name] = "unavailable-or-malformed";
    }
  }
  for (const [site, base] of Object.entries({
    staging: "https://staging-gateway-staging-ac22d493.up.railway.app",
    public: "https://app.mywhalewallet.com",
  })) {
    await check(site + "-health", base + "/health", value => value.ok === true);
    await check(site + "-shell", base + "/", text => text.includes('id="root"') && text.includes("<script"));
    if (site === "staging") {
      await check("staging-setup", base + "/api/meta", value => value.passkeyWalletsConfigured === true);
    }
    await check(site + "-networks", base + "/api/meta", ({ hostedChains: chains }) =>
      nonempty(chains) && chains.every(key => typeof key === "string" && /^[a-z0-9]+$/.test(key) && key !== "blast") &&
      ["base", "arbitrum", "solana"].every(key => chains.includes(key)));
  }
  await check("lifi", "https://li.quest/v1/chains", value => value.chains.some(chain => chain.key === "eth"));
  for (const host of ["api.hyperliquid.xyz", "api.hyperliquid-testnet.xyz"]) {
    await check(host, "https://" + host + "/info", value => nonempty(value.universe) && value.universe.every(market => typeof market.name === "string"), { type: "meta" });
  }
  if (!positive(input)) return { ...results, quotes: "missing-or-invalid-runtime-input" };
  const tokenIn = asset("ethereum", "USDC");
  const tokenOut = asset("ethereum", "WETH");
  const kyber = new URLSearchParams({ tokenIn, tokenOut, amountIn: input });
  await check("kyber", "https://aggregator-api.kyberswap.com/ethereum/api/v1/routes?" + kyber, value => {
    const route = value.data.routeSummary;
    return value.code === 0 && route.tokenIn.toLowerCase() === tokenIn.toLowerCase() &&
      route.tokenOut.toLowerCase() === tokenOut.toLowerCase() && route.amountIn === input &&
      positive(route.amountOut) && nonempty(route.route) && route.route.every(nonempty);
  });
  const inputMint = asset("solana", "USDC");
  const outputMint = asset("solana", "SOL");
  for (const direct of [true, false]) {
    const params = new URLSearchParams({ inputMint, outputMint, amount: input, onlyDirectRoutes: String(direct) });
    await check(direct ? "jupiter-direct" : "jupiter-general", "https://api.jup.ag/swap/v1/quote?" + params,
      value => value.inputMint === inputMint && value.outputMint === outputMint && value.inAmount === input &&
        positive(value.outAmount) && nonempty(value.routePlan) && value.routePlan.every(step => step.swapInfo?.ammKey &&
          (!direct || (step.swapInfo.inputMint === inputMint && step.swapInfo.outputMint === outputMint))));
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await inspect(fetch, process.env.WHALE_PROBE_UNITS);
  console.log(JSON.stringify(report));
  if (Object.values(report).some(value => value !== "passed")) process.exitCode = 1;
}

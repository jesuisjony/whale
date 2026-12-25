import { QUOTE_ASSETS } from "../dist/src/chains.js";

export async function rehearse(request) {
  const call = async (name, args) => {
    const result = await request("tools/call", { name, arguments: args });
    return JSON.parse(result.content[0].text);
  };
  const chainKey = "base";
  const token = QUOTE_ASSETS[chainKey].find(asset => asset.symbol === "USDC");
  const asset = { symbol: token.symbol, address: token.address, decimals: token.decimals };
  const to = "sample-recipient";
  const amount = dollars => String(dollars * 10 ** asset.decimals);
  await call("caps", { action: "set", bridgePerTx: 10, bridgeDaily: 20 });
  const report = await call("caps", { action: "show" });
  if (report.caps.bridgePerTx.value !== 10 || report.caps.bridgeDaily.value !== 20) throw new Error("Sample limits did not match.");
  console.log("1. Temporary bridge limits · $10 per request · $20 per day");
  const preview = await call("transfer", { mode: "dry_run", idempotencyKey: "whale-demo", asset: { ...asset, chainKey }, amount: amount(1), to });
  if (preview.status !== "would_send") throw new Error("Expected a transfer preview.");
  console.log("2. Transfer preview · 1 USDC on Base to a fictional recipient. No funds moved.");
  console.log("3. Sample bridge checks · Base to Arbitrum");
  for (const value of [5, 15, 25]) {
    const result = await call("ready", { operation: "bridge", chainKey, toChainKey: "arbitrum", asset, to, amount: amount(value), fix: false });
    const blocked = kind => result.blockers.some(item => item.type === kind);
    const over = cap => result.blockers.some(item => item.type === "cap_exceeded" && item.cap === cap);
    if (result.ready !== false || !blocked("no_signer") || !blocked("broadcast_off") ||
        over("bridgePerTx") !== (value > 10) || over("bridgeDaily") !== (value > 20)) throw new Error("Unexpected sample readiness result.");
    const reason = value > 20 ? "over both limits" : value > 10 ? "over the request limit" : "within both limits";
    console.log(`   $${value} · ${reason}`);
  }
  console.log("No bridge was submitted. All three checks remained blocked. No signer, signature or transaction hash.");
  console.log("Your agent settings and saved limits are unchanged.");
}

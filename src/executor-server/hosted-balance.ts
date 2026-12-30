import { addressFitsChain } from "../balances.js";
import { chainByKey } from "../chains.js";
import { readAddressBalance, readEvmBalances } from "../command-callers.js";
import { rpcLists } from "../config.js";
import { HOSTED_CHAINS } from "../gateway/policy.js";
import { acceptDecimals } from "../token-decimals.js";
import { publicBalanceRpcs } from "./balance-rpcs.js";

const quantity = /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i;
const word = /^0x[0-9a-f]{64}$/i;

export async function hostedBalance(env: NodeJS.ProcessEnv, chainKey: string, address: string, tokens: readonly string[] = []): ReturnType<typeof readAddressBalance> {
  const spec = chainByKey(chainKey);
  const warned = new Set<string>();
  function fail(category: string) {
    if (!warned.has(category)) console.warn(`Hosted balance ${spec?.key ?? "unknown"}: ${category}`);
    warned.add(category);
    return null;
  }
  const unread = { holdings: [], reason: `the ${chainKey} RPC did not return a balance` };
  if (!spec || !HOSTED_CHAINS.includes(chainKey)) {
    fail("disabled");
    return { holdings: [], reason: `${chainKey} is disabled` };
  }
  const urls = new Set([...(rpcLists(env)[chainKey] ?? []), ...(publicBalanceRpcs[chainKey] ?? [])]);
  if (!urls.size) {
    fail("missing RPC");
    return { holdings: [], reason: `${spec.rpcEnv} is unset` };
  }
  if (!addressFitsChain(chainKey, address)) {
    fail("invalid address");
    return unread;
  }
  if (spec.chain.kind !== "evm") {
    const result = await readAddressBalance({ ...env, DISABLED_CHAINS: undefined }, chainKey, address).catch(() => unread);
    if (result.reason) fail("RPC failure");
    return result;
  }

  async function request(url: string, method: string, params: unknown[]) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(1_500),
      });
      if (!response.ok) return fail(`HTTP ${response.status}`);
      const reply = await response.json();
      if (reply?.error) return fail("RPC error");
      const pattern = method === "eth_call" ? word : quantity;
      if (reply?.jsonrpc !== "2.0" || reply.id !== 1 || typeof reply.result !== "string" || !pattern.test(reply.result)) return fail("malformed response");
      return BigInt(reply.result);
    } catch (error) {
      if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) return fail("timeout");
      return fail(error instanceof SyntaxError ? "malformed response" : "RPC failure");
    }
  }

  const expected = BigInt(spec.chain.chainId);
  const probes = new Map<string, Promise<bigint | null>>();
  async function read(method: string, params: unknown[], decimals = false) {
    for (const url of urls) {
      if (!probes.has(url)) probes.set(url, request(url, "eth_chainId", []));
      const id = await probes.get(url);
      if (id !== expected) {
        if (id !== null) fail("chain ID mismatch");
        continue;
      }
      const value = await request(url, method, params);
      if (value === null) continue;
      if (!decimals || acceptDecimals(Number(value)) !== null) return value;
      fail("malformed response");
    }
    return null;
  }

  const balanceOf = `0x70a08231${address.slice(2).padStart(64, "0")}`;
  return readEvmBalances(spec, address, tokens, async (token) => {
    if (token === undefined) return read("eth_getBalance", [address, "latest"]);
    if (!addressFitsChain(chainKey, token)) return fail("invalid token");
    return read("eth_call", [{ to: token, data: balanceOf }, "latest"]);
  }, async (token) => {
    const value = await read("eth_call", [{ to: token, data: "0x313ce567" }, "latest"], true);
    return value === null ? null : Number(value);
  });
}

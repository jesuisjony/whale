export type HostedClientOptions = { gatewayUrl: string; apiKey: string; fetchImpl?: typeof fetch; timeoutMs?: number };

// An API key has nothing to renew. A sign-in renews by refreshing its access token.
export type GatewayAuth = { label: string; token(): Promise<string>; renew?(stale: string): Promise<string> };

const API_KEY = "this API key";

export function apiKeyAuth(apiKey: string): GatewayAuth {
  return { label: API_KEY, token: async () => apiKey };
}

export class WhaleToolError extends Error {
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(message);
  }
}

function failureCode(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  if (error.name === "TimeoutError" || error.name === "AbortError") return "timed out";
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return code;
  return failureCode(error.cause);
}

function unreachable(error: unknown): Error {
  const code = failureCode(error);
  return new Error(code ? `the Whale gateway is unreachable (${code})` : "the Whale gateway is unreachable", { cause: error });
}

async function refusal(response: Response, credential = API_KEY): Promise<{ code: number; message: string }> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const error = body?.error;
  if (typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string") {
    const { code, message } = error as { code?: unknown; message: string };
    return { code: typeof code === "number" ? code : -32000, message };
  }
  const reason = /error="([^"]*)"/.exec(response.headers.get("www-authenticate") ?? "")?.[1] ?? (typeof error === "string" ? error : null);
  const what = response.status === 401 ? `the Whale gateway refused ${credential}` : `the Whale gateway answered ${response.status}`;
  return { code: -32000, message: reason ? `${what}: ${reason}` : what };
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const KEY_IN_HOST = /whale_[0-9a-f]{12}_/i;

export function mcpEndpoint(gatewayUrl: string): string {
  const url = URL.parse(gatewayUrl);
  if (!url) throw new TypeError("the gateway URL is not a URL");
  const local = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !local) throw new Error("the gateway URL must be https (http only for localhost)");
  if (url.username || url.password || url.search || url.hash) throw new Error("the gateway URL must not carry credentials, a query, or a fragment");
  if (KEY_IN_HOST.test(url.hostname)) throw new Error("the gateway URL's host looks like a Whale API key");
  return new URL("/mcp", url.origin).toString();
}

export function checkApiKey(apiKey: string): void {
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error("the API key must be one line of printable characters with no spaces");
}

export function createHostedClient(options: HostedClientOptions) {
  checkApiKey(options.apiKey);
  const endpoint = mcpEndpoint(options.gatewayUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  let id = 0;

  async function rpc(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    id += 1;
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${options.apiKey}`, "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
    }).catch((error: unknown) => {
      throw unreachable(error);
    });
    if (!response.ok) throw new Error((await refusal(response)).message);
    const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new Error(body.error.message ?? "the gateway returned an error");
    return body.result;
  }

  async function call<T>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = (await rpc("tools/call", { name: tool, arguments: args })) as { isError?: boolean; content?: { type: string; text: string }[] };
    const text = result.content?.find((part) => part.type === "text")?.text ?? "";
    if (result.isError) throw new WhaleToolError(tool, text);
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  return {
    rpc,
    call,
    tools: async () => ((await rpc("tools/list")) as { tools: { name: string; description: string }[] }).tools,
    walletStatus: () => call<Record<string, unknown>>("wallet_status"),
    depositAddress: (chain: string) => call<{ chain: string; address: string }>("deposit_address", { chain }),
    balance: (chain: string) => call<Record<string, unknown>>("balance", { chain }),
    quote: (args: { chain: string; sellToken: string; buyToken: string; sellAmount: string; slippageBps?: number }) => call<Record<string, unknown>>("quote", args),
    swap: (args: { chain: string; sellToken: string; buyToken: string; sellAmount: string; idempotencyKey: string; slippageBps?: number }) => call<Record<string, unknown>>("swap", args),
    transfer: (args: { chain: string; token: string; to: string; amount: string; idempotencyKey: string }) => call<Record<string, unknown>>("transfer", args),
    bridge: (args: { fromChain: string; toChain: string; asset: "USDC" | "USDT" | "ETH"; toAsset?: "USDC" | "USDT" | "ETH" | "POL" | "BNB" | "MON" | "SOL"; to: string; amount: string; idempotencyKey: string }) => call<Record<string, unknown>>("bridge", args),
  };
}

export type BridgeOptions = { gatewayUrl: string; auth: GatewayAuth; fetchImpl?: typeof fetch; timeoutMs?: number };

// A 401 is refused before the gateway runs anything, so one retry with a renewed token cannot repeat a send.
export function createBridge(options: BridgeOptions | HostedClientOptions) {
  const auth = "auth" in options ? options.auth : (checkApiKey(options.apiKey), apiKeyAuth(options.apiKey));
  const endpoint = mcpEndpoint(options.gatewayUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const post = (message: unknown, token: string) =>
    fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
    });
  return async (message: unknown): Promise<unknown> => {
    const id = typeof message === "object" && message !== null && !Array.isArray(message) ? (message as { id?: unknown }).id : null;
    let token: string;
    try {
      token = await auth.token();
    } catch (error) {
      return id === undefined ? null : { jsonrpc: "2.0", id, error: { code: -32001, message: error instanceof Error ? error.message : "the Whale sign-in failed" } };
    }
    try {
      let response = await post(message, token);
      if (response.status === 401 && auth.renew) {
        const renewed = await auth.renew(token).catch((error: unknown) => error as Error);
        if (renewed instanceof Error) return id === undefined ? null : { jsonrpc: "2.0", id, error: { code: -32001, message: renewed.message } };
        response = await post(message, renewed);
      }
      if (response.status === 202 || id === undefined) return null;
      if (!response.ok) return { jsonrpc: "2.0", id, error: await refusal(response, auth.label) };
      return (await response.json()) as unknown;
    } catch (error) {
      return id === undefined ? null : { jsonrpc: "2.0", id, error: { code: -32000, message: unreachable(error).message } };
    }
  };
}

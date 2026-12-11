import { rm } from "node:fs/promises";
import { mcpEndpoint, type GatewayAuth } from "./hosted-client.js";
import { EXPIRY_SLACK_MS, login, readStored, refreshCredentials, withLock, type Credentials } from "./login.js";

export type OAuthDeps = {
  gatewayUrl: string;
  credentialsPath: string;
  deviceName: string;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

// The gateway allows only the device grant for whale-cli, so this reuses `whale login` rather than a loopback redirect.
// Messages carry the user code at most. Tokens and the device code would let anyone holding the log act as the agent.
export function oauthAuth(deps: OAuthDeps): GatewayAuth {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const origin = new URL(mcpEndpoint(deps.gatewayUrl)).origin;
  let signingIn: { prompt: string | null; ready: Promise<void> } | null = null;
  let renewing: Promise<string> | null = null;

  function forThisGateway(credentials: Credentials | null): Credentials | null {
    if (credentials && credentials.gateway !== origin) {
      throw new Error(`the sign-in in ${deps.credentialsPath} is for ${credentials.gateway}, not ${origin}. Run \`whale login --gateway ${origin}\`, or set WHALE_CREDENTIALS to another file`);
    }
    return credentials;
  }

  // The first call starts the device login and waits for its code, so the agent can show the user where to approve.
  async function startSignIn(): Promise<never> {
    if (!signingIn) {
      const attempt: { prompt: string | null; ready: Promise<void> } = { prompt: null, ready: Promise.resolve() };
      let shown = () => {};
      attempt.ready = new Promise<void>((resolve) => (shown = resolve));
      signingIn = attempt;
      const write = (line: string) => {
        deps.log(line);
        if (attempt.prompt !== null) return;
        attempt.prompt = line.replace(/Waiting for approval …\s*$/, "").replace(/\s+/g, " ").trim();
        shown();
      };
      void login({ gatewayUrl: origin, deviceName: deps.deviceName, credentialsPath: deps.credentialsPath, fetchImpl, sleep, now, write }).then(
        () => undefined,
        (error: unknown) => deps.log(`whale: sign-in stopped: ${error instanceof Error ? error.message : "unknown error"}\n`),
      ).finally(() => {
        if (signingIn === attempt) signingIn = null;
        shown();
      });
    }
    const attempt = signingIn;
    await attempt.ready;
    throw new Error(attempt.prompt ? `Sign in to the Whale gateway first. ${attempt.prompt}` : `the gateway at ${origin} did not start a device login. Run \`whale login\``);
  }

  async function refresh(stale: string): Promise<string> {
    return withLock(deps.credentialsPath, sleep, async () => {
      const current = forThisGateway(await readStored(deps.credentialsPath));
      if (!current) return startSignIn();
      // Another forwarder may have rotated while this one waited for the lock.
      if (current.accessToken !== stale && Date.parse(current.accessExpiresAt) - now() > EXPIRY_SLACK_MS) return current.accessToken;
      const refreshed = await refreshCredentials(fetchImpl, deps.credentialsPath, origin, current, now);
      if (refreshed.ok) return refreshed.credentials.accessToken;
      if (refreshed.unreachable) throw new Error(`the gateway at ${origin} is unreachable`);
      if (refreshed.invalidGrant) {
        await rm(deps.credentialsPath, { force: true });
        return startSignIn();
      }
      throw new Error(`the gateway refused to refresh the sign-in (HTTP ${refreshed.status})`);
    });
  }

  function renew(stale: string): Promise<string> {
    renewing ??= refresh(stale).finally(() => {
      renewing = null;
    });
    return renewing;
  }

  async function token(): Promise<string> {
    if (renewing) return renewing;
    const current = forThisGateway(await readStored(deps.credentialsPath));
    if (!current) return startSignIn();
    if (Date.parse(current.accessExpiresAt) - now() > EXPIRY_SLACK_MS) return current.accessToken;
    return renew(current.accessToken);
  }

  return { token, renew, label: "this sign-in" };
}

import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { mcpEndpoint } from "./hosted-client.js";

export const CLI_CLIENT_ID = "whale-cli";
export const EXPIRY_SLACK_MS = 60_000;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const REQUEST_TIMEOUT_MS = 15_000;
const LOCK_WAIT_MS = 20_000;
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 50;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const started = z.object({
  device_code: z.string().min(1),
  user_code: z.string().regex(/^[A-Z]{4}-[A-Z]{4}$/),
  verification_uri: z.url(),
  verification_uri_complete: z.url().optional(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive().default(5),
});
export const tokens = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number().int().positive(), token_type: z.literal("Bearer") });
export const oauthError = z.object({ error: z.string() });

const stored = z.object({
  version: z.literal(1),
  gateway: z.string(),
  clientId: z.literal(CLI_CLIENT_ID),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  accessExpiresAt: z.iso.datetime(),
});

const safeDisplay = z.string().regex(/^[\x20-\x7e]{1,64}$/);
const whoamiResponse = z.object({
  agent: z.object({ id: safeDisplay, name: safeDisplay }),
  wallet: z.object({ id: safeDisplay, label: safeDisplay, status: safeDisplay.optional() }),
});

export type Credentials = { version: 1; gateway: string; clientId: string; accessToken: string; refreshToken: string; accessExpiresAt: string };
export type LoginDeps = {
  gatewayUrl: string;
  deviceName: string;
  credentialsPath: string;
  write: (line: string) => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};
export type LogoutDeps = {
  credentialsPath: string;
  write: (line: string) => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};
export type LogoutResult = { removed: boolean; revoked: boolean; gateway?: string };
export type WhoamiDeps = {
  credentialsPath: string;
  write: (line: string) => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};
export type WhoamiResult = {
  gateway: string;
  wallet: { id: string; label: string; status?: string | undefined };
  agent: { id: string; name: string };
  accessExpiresAt: string;
};

// The gateway's error text never reaches the terminal, so only these fixed lines do.
const STOPPED: Record<string, string> = {
  access_denied: "The request was denied on the dashboard.",
  expired_token: "The code expired before it was approved. Run `whale login` again.",
};

export function credentialsPath(env: NodeJS.ProcessEnv): string {
  if (env.WHALE_CREDENTIALS) return env.WHALE_CREDENTIALS;
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "whale", "credentials");
}

// Written to a fresh 0600 file and renamed over the old one, so no reader ever sees a wider mode or half a file.
export async function writeCredentials(path: string, credentials: Credentials): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(`${JSON.stringify(credentials, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  await chmod(path, 0o600);
}

async function readJsonResponse(response: Response): Promise<{ status: number; body: unknown }> {
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: null };
  }
}

export async function postForm(fetchImpl: typeof fetch, url: string, fields: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return readJsonResponse(response);
}

// RFC 8628 from the device's side: start, show the code, poll at the interval the gateway sets, and keep the tokens
// in a 0600 file. Neither token nor the device code is ever written to the terminal.
export async function login(deps: LoginDeps): Promise<Credentials> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const origin = new URL(mcpEndpoint(deps.gatewayUrl)).origin;

  const start = await postForm(fetchImpl, `${origin}/oauth/device_authorization`, { client_id: CLI_CLIENT_ID, scope: "wallet", device_name: deps.deviceName });
  const device = started.safeParse(start.body);
  if (start.status !== 200 || !device.success) throw new Error(`the gateway at ${origin} did not start a device login (HTTP ${start.status})`);
  const { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri, expires_in: expiresIn } = device.data;

  deps.write(`On any phone or computer, open:\n  ${verificationUri}\nand enter:\n  ${userCode}\n  code expires in ${Math.round(expiresIn / 60)} minutes\nWaiting for approval …\n`);
  const deadline = now() + expiresIn * 1000;
  let interval = device.data.interval;
  while (now() < deadline) {
    await sleep(interval * 1000);
    const poll = await postForm(fetchImpl, `${origin}/oauth/token`, { grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: CLI_CLIENT_ID });
    const granted = tokens.safeParse(poll.body);
    if (poll.status === 200 && granted.success) {
      const credentials: Credentials = {
        version: 1,
        gateway: origin,
        clientId: CLI_CLIENT_ID,
        accessToken: granted.data.access_token,
        refreshToken: granted.data.refresh_token,
        accessExpiresAt: new Date(now() + granted.data.expires_in * 1000).toISOString(),
      };
      await withLock(deps.credentialsPath, sleep, () => writeCredentials(deps.credentialsPath, credentials));
      deps.write(`✓ Connected to ${origin}\n✓ Tokens stored in ${deps.credentialsPath} (0600) · access ${Math.round(granted.data.expires_in / 60)} min, refresh rotates\n`);
      return credentials;
    }
    const error = oauthError.safeParse(poll.body).data?.error;
    if (error === "slow_down") interval += 5;
    else if (error !== "authorization_pending") throw new Error(STOPPED[error ?? ""] ?? `the gateway refused the device login (HTTP ${poll.status})`);
  }
  throw new Error(STOPPED.expired_token);
}

export async function readStored(path: string): Promise<Credentials | null> {
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (text === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const parsed = stored.safeParse(json);
  if (!parsed.success) throw new Error(`the credentials in ${path} are not a Whale sign-in. Run \`whale login\` again`);
  return parsed.data;
}

export async function withLock<T>(path: string, sleep: (ms: number) => Promise<void>, work: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  for (let waited = 0; ; waited += LOCK_POLL_MS) {
    try {
      await (await open(lock, "wx", 0o600)).close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const held = await stat(lock).catch(() => null);
      if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) await rm(lock, { force: true });
      else if (waited >= LOCK_WAIT_MS) throw new Error(`another Whale process has held ${lock} for too long`);
      else await sleep(LOCK_POLL_MS);
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

export async function refreshCredentials(
  fetchImpl: typeof fetch,
  credentialsFile: string,
  origin: string,
  current: Credentials,
  now: () => number,
): Promise<{ ok: true; credentials: Credentials } | { ok: false; invalidGrant: boolean; unreachable?: boolean; status: number }> {
  let answer: { status: number; body: unknown };
  try {
    answer = await postForm(fetchImpl, `${origin}/oauth/token`, { grant_type: "refresh_token", refresh_token: current.refreshToken, client_id: CLI_CLIENT_ID });
  } catch {
    return { ok: false, invalidGrant: false, unreachable: true, status: 0 };
  }
  const granted = tokens.safeParse(answer.body);
  if (answer.status === 200 && granted.success) {
    const next: Credentials = {
      ...current,
      accessToken: granted.data.access_token,
      refreshToken: granted.data.refresh_token,
      accessExpiresAt: new Date(now() + granted.data.expires_in * 1000).toISOString(),
    };
    await writeCredentials(credentialsFile, next);
    return { ok: true, credentials: next };
  }
  return { ok: false, invalidGrant: oauthError.safeParse(answer.body).data?.error === "invalid_grant", status: answer.status };
}

export async function logout(deps: LogoutDeps): Promise<LogoutResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  return withLock(deps.credentialsPath, sleep, async () => {
    const exists = await stat(deps.credentialsPath).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    if (!exists) {
      deps.write(`Not signed in (no credentials at ${deps.credentialsPath}).\n`);
      return { removed: false, revoked: false };
    }
    let current: Credentials | null = null;
    let origin: string | undefined;
    let revoked = false;
    let failure = "";
    try {
      current = await readStored(deps.credentialsPath);
    } catch {
      failure = "invalid credentials file";
    }
    if (current) {
      try {
        origin = new URL(mcpEndpoint(current.gateway)).origin;
      } catch {
        failure = "invalid gateway URL";
      }
    }
    if (current && origin) {
      try {
        const answer = await postForm(fetchImpl, `${origin}/oauth/revoke`, {
          token: current.refreshToken,
          token_type_hint: "refresh_token",
          client_id: current.clientId,
        });
        revoked = answer.status >= 200 && answer.status < 300;
        if (!revoked) failure = `HTTP ${answer.status}`;
      } catch {
        failure = "gateway unreachable";
      }
    }
    await rm(deps.credentialsPath, { force: true });
    if (revoked && origin) deps.write(`✓ Revoked sign-in at ${origin} and removed ${deps.credentialsPath}\n`);
    else if (origin) deps.write(`Removed ${deps.credentialsPath}, but revoke at ${origin} failed (${failure}). Revoke the agent in the dashboard.\n`);
    else deps.write(`Removed ${deps.credentialsPath}, but revoke failed (${failure}). Revoke the agent in the dashboard.\n`);
    return origin ? { removed: true, revoked, gateway: origin } : { removed: true, revoked };
  });
}

async function fetchWhoami(fetchImpl: typeof fetch, origin: string, accessToken: string): Promise<{ status: number; body: unknown }> {
  try {
    const response = await fetchImpl(`${origin}/oauth/whoami`, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return await readJsonResponse(response);
  } catch {
    throw new Error(`the gateway at ${origin} is unreachable`);
  }
}

export async function whoami(deps: WhoamiDeps): Promise<WhoamiResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const storedCredentials = await readStored(deps.credentialsPath);
  if (!storedCredentials) throw new Error(`not signed in (no credentials at ${deps.credentialsPath}). Run \`whale login\` first`);
  let current = storedCredentials;
  const origin = new URL(mcpEndpoint(current.gateway)).origin;
  let refreshed = false;
  const renew = async (stale: string): Promise<Credentials> => {
    refreshed = true;
    return withLock(deps.credentialsPath, sleep, async () => {
      const latest = await readStored(deps.credentialsPath);
      if (!latest) throw new Error(`not signed in (no credentials at ${deps.credentialsPath}). Run \`whale login\` first`);
      const latestOrigin = new URL(mcpEndpoint(latest.gateway)).origin;
      if (latestOrigin !== origin) throw new Error(`the sign-in in ${deps.credentialsPath} changed gateways while refreshing`);
      if (latest.accessToken !== stale && Date.parse(latest.accessExpiresAt) - now() > EXPIRY_SLACK_MS) return latest;
      const result = await refreshCredentials(fetchImpl, deps.credentialsPath, origin, latest, now);
      if (result.ok) return result.credentials;
      if (result.unreachable) throw new Error(`the gateway at ${origin} is unreachable`);
      if (result.invalidGrant) throw new Error(`the sign-in at ${origin} is no longer valid. Run \`whale login\` again`);
      throw new Error(`the gateway at ${origin} refused to refresh the sign-in (HTTP ${result.status})`);
    });
  };
  if (Date.parse(current.accessExpiresAt) - now() <= EXPIRY_SLACK_MS) current = await renew(current.accessToken);
  let answer = await fetchWhoami(fetchImpl, origin, current.accessToken);
  if (answer.status === 401 && !refreshed) {
    current = await renew(current.accessToken);
    answer = await fetchWhoami(fetchImpl, origin, current.accessToken);
  }
  if (answer.status === 401) throw new Error(`the sign-in at ${origin} was refused. Run \`whale login\` again`);
  const parsed = whoamiResponse.safeParse(answer.body);
  if (answer.status !== 200 || !parsed.success) throw new Error(`the gateway at ${origin} did not answer whoami (HTTP ${answer.status})`);
  const { agent, wallet } = parsed.data;
  const fields = [agent.id, agent.name, wallet.id, wallet.label, wallet.status ?? ""];
  if (fields.some((value) => value.includes(current.accessToken) || value.includes(current.refreshToken) || /\b(?:wat|wrt)_/.test(value))) {
    throw new Error(`the gateway at ${origin} returned an unsafe whoami response`);
  }
  const walletLine = `${wallet.label} (${wallet.id})${wallet.status === "frozen" ? " [frozen]" : ""}`;
  deps.write(`gateway: ${origin}\nwallet: ${walletLine}\nagent: ${agent.name}\naccess expires: ${current.accessExpiresAt}\n`);
  return { gateway: origin, wallet, agent, accessExpiresAt: current.accessExpiresAt };
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index < 0 ? undefined : argv[index + 1];
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  const gatewayUrl = flag(argv, "--gateway") ?? env.WHALE_GATEWAY_URL;
  if (!gatewayUrl) throw new Error("set WHALE_GATEWAY_URL or pass --gateway <url> to name the Whale gateway to sign in to");
  const deviceName = (flag(argv, "--name") ?? hostname()).trim().slice(0, 64);
  await login({ gatewayUrl, deviceName, credentialsPath: credentialsPath(env), write: (line) => process.stdout.write(line) });
}

export async function logoutMain(env: NodeJS.ProcessEnv): Promise<void> {
  await logout({ credentialsPath: credentialsPath(env), write: (line) => process.stdout.write(line) });
}

export async function whoamiMain(env: NodeJS.ProcessEnv): Promise<void> {
  await whoami({ credentialsPath: credentialsPath(env), write: (line) => process.stdout.write(line) });
}

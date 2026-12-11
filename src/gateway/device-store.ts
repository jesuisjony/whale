import { randomBytes, randomInt } from "node:crypto";
import type pg from "pg";
import { inTransaction } from "./accounts.js";
import { secretHash, type NewAgent } from "./agents.js";
import { connectAgent, issuePair, revokeOAuthCredentials, type TokenPair } from "./oauth-store.js";

export const DEVICE_CLIENT = { id: "whale-cli", name: "Whale CLI" } as const;
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const DEVICE_TTL_MS = 10 * 60 * 1000;
export const POLL_INTERVAL_SECONDS = 5;
const MAX_INTERVAL_SECONDS = 60;
const EXPIRED_RETENTION_MS = 24 * 60 * 60 * 1000;
const CODE_ATTEMPTS = 3;
// RFC 8628 section 6.1: consonants only, so a code never spells a word and never mixes up 0/O or 1/I.
const ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE = /^[BCDFGHJKLMNPQRSTVWXZ]{8}$/;
const DEVICE_CODE = /^[A-Za-z0-9_-]{43}$/;

export type DeviceStart = { deviceCode: string; userCode: string };
export type DeviceRequest = { deviceName: string; requesterIp: string; createdAt: string; expiresAt: string };
export type DevicePollError = { error: "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | "invalid_grant" | "invalid_client" };

// The owner may type the code in lower case or with the dash the CLI prints.
export function normalizeUserCode(raw: string): string | null {
  const code = raw.toUpperCase().replace(/[\s-]/g, "");
  return USER_CODE.test(code) ? code : null;
}

export function displayUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function newUserCode(): string {
  return Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
}

export async function startDevice(pool: pg.Pool, input: { deviceName: string; requesterIp: string; resource: string }, now = Date.now()): Promise<DeviceStart> {
  await pool.query("DELETE FROM device_requests WHERE expires_at < $1", [new Date(now - EXPIRED_RETENTION_MS)]);
  await pool.query("INSERT INTO oauth_clients (id, kind, name, redirect_uris) VALUES ($1, 'device', $2, '{}') ON CONFLICT (id) DO NOTHING", [DEVICE_CLIENT.id, DEVICE_CLIENT.name]);
  const deviceCode = randomBytes(32).toString("base64url");
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
    const userCode = newUserCode();
    const inserted = await pool.query(
      `INSERT INTO device_requests (user_code, device_code_hash, client_id, device_name, requester_ip, resource, interval_seconds, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (user_code) DO NOTHING`,
      [userCode, secretHash(deviceCode), DEVICE_CLIENT.id, input.deviceName, input.requesterIp.slice(0, 64), input.resource, POLL_INTERVAL_SECONDS, new Date(now + DEVICE_TTL_MS)],
    );
    if (inserted.rowCount === 1) return { deviceCode, userCode };
  }
  throw new Error("no free device user code");
}

export async function pendingDevice(pool: pg.Pool, userCode: string, now = Date.now()): Promise<DeviceRequest | null> {
  const found = await pool.query<{ device_name: string; requester_ip: string; created_at: Date; expires_at: Date }>(
    "SELECT device_name, requester_ip, created_at, expires_at FROM device_requests WHERE user_code = $1 AND status = 'pending' AND expires_at > $2",
    [userCode, new Date(now)],
  );
  const row = found.rows[0];
  return row ? { deviceName: row.device_name, requesterIp: row.requester_ip, createdAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString() } : null;
}

export async function denyDevice(pool: pg.Pool, userCode: string, now = Date.now()): Promise<boolean> {
  const denied = await pool.query("UPDATE device_requests SET status = 'denied' WHERE user_code = $1 AND status = 'pending' AND expires_at > $2", [userCode, new Date(now)]);
  return denied.rowCount === 1;
}

export async function approveDevice(pool: pg.Pool, input: NewAgent & { userCode: string }, now = Date.now()): Promise<true | null | { refused: "wallet_frozen" }> {
  return inTransaction(pool, async (client) => {
    const found = await client.query<{ client_id: string; device_name: string }>(
      "SELECT client_id, device_name FROM device_requests WHERE user_code = $1 AND status = 'pending' AND expires_at > $2 FOR UPDATE",
      [input.userCode, new Date(now)],
    );
    const request = found.rows[0];
    if (!request) return null;
    const agentId = await connectAgent(client, { ...input, clientId: request.client_id, clientName: `${DEVICE_CLIENT.name} on ${request.device_name}`, signInMethod: "device_code" });
    if (typeof agentId !== "string") return agentId;
    await client.query("UPDATE device_requests SET status = 'approved', agent_id = $2 WHERE user_code = $1", [input.userCode, agentId]);
    return true as const;
  });
}

// A device code redeems once. A second redemption means someone else holds it, so every token it minted stops working.
export async function pollDevice(pool: pg.Pool, input: { deviceCode: string; clientId: string }, now = Date.now()): Promise<TokenPair | DevicePollError> {
  if (!DEVICE_CODE.test(input.deviceCode)) return { error: "invalid_grant" };
  const hash = secretHash(input.deviceCode);
  return inTransaction(pool, async (client) => {
    await client.query("SELECT 1 FROM agents WHERE id = (SELECT agent_id FROM device_requests WHERE device_code_hash = $1) FOR NO KEY UPDATE", [hash]);
    const found = await client.query<{ client_id: string; status: string; agent_id: string | null; resource: string; interval_seconds: number; polled_at: Date | null; expires_at: Date }>(
      "SELECT client_id, status, agent_id, resource, interval_seconds, polled_at, expires_at FROM device_requests WHERE device_code_hash = $1 FOR UPDATE",
      [hash],
    );
    const row = found.rows[0];
    if (!row) return { error: "invalid_grant" as const };
    if (row.client_id !== input.clientId) return { error: "invalid_client" as const };
    if (row.status === "redeemed") {
      await revokeOAuthCredentials(client, row.agent_id as string);
      return { error: "invalid_grant" as const };
    }
    if (row.status === "denied") return { error: "access_denied" as const };
    if (row.expires_at.getTime() <= now) return { error: "expired_token" as const };
    if (row.status === "approved") {
      await client.query("UPDATE device_requests SET status = 'redeemed' WHERE device_code_hash = $1", [hash]);
      return issuePair(client, row.agent_id as string, row.resource, now);
    }
    const early = row.polled_at !== null && now - row.polled_at.getTime() < row.interval_seconds * 1000;
    const interval = early ? Math.min(row.interval_seconds + 5, MAX_INTERVAL_SECONDS) : row.interval_seconds;
    await client.query("UPDATE device_requests SET polled_at = $2, interval_seconds = $3 WHERE device_code_hash = $1", [hash, new Date(now), interval]);
    return { error: early ? ("slow_down" as const) : ("authorization_pending" as const) };
  });
}

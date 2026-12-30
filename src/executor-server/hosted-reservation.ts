import { z } from "zod";
import { addressKey, chainByKey } from "../chains.js";
import type { AppConfig } from "../config.js";
import type { Send } from "../hosted-commands.js";
import { dailyRefusal, perTxRefusal, thresholdReason, today } from "../gateway/mcp-sends.js";
import { denyReason } from "../gateway/mcp-tools.js";
import { bindingOf } from "../gateway/passkeys.js";
import { storedLimitsSchema, storedPolicySchema } from "../gateway/policy.js";
import { recipientDecision } from "../gateway/send-ledger.js";
import type { TransactionSigner } from "../managed-signer.js";
import { poolFor } from "../spend.js";
import type { HostedSendKey } from "./hosted-journal.js";

export type LiveExecutor = {
  config: Pick<AppConfig, "live" | "killSwitch" | "enabledChainKeys">;
  signer: Pick<TransactionSigner, "backend" | "evmAddress" | "solanaAddress">;
  organization: string;
  send(command: Send, usd: number, sender: string, agentId: string): Promise<unknown>;
};

export type HostedAccess = {
  config: LiveExecutor["config"];
  publicKey: string;
  killSwitchEnabled(): Promise<boolean>;
  forOrganization(organization: string, walletId: string): LiveExecutor;
};

export function liveEnabled(live?: HostedAccess): live is HostedAccess {
  return !!live && live.config.live && !live.config.killSwitch && !live.config.enabledChainKeys.has("blast");
}

const readiness = z.strictObject({ walletId: z.uuid(), delegatePublicKey: z.string().min(1) });

export async function walletOrganization(databaseUrl: string, walletId: string) {
  const pool = await poolFor(databaseUrl);
  const found = await pool.query<{ turnkey_sub_org_id: string | null }>(
    "SELECT turnkey_sub_org_id FROM wallets WHERE id = $1 AND live AND status = 'active' AND level = 'enclave'",
    [walletId],
  );
  return found.rows[0]?.turnkey_sub_org_id;
}

export async function executorForWallet(databaseUrl: string, live: HostedAccess, body: unknown): Promise<LiveExecutor | null> {
  const input = readiness.safeParse(body);
  if (!input.success || input.data.delegatePublicKey !== live.publicKey || await live.killSwitchEnabled()) return null;
  const organization = await walletOrganization(databaseUrl, input.data.walletId);
  if (!organization?.trim()) return null;
  const executor = live.forOrganization(organization, input.data.walletId);
  return executor.signer.backend === "turnkey" && executor.organization === organization ? executor : null;
}

export async function liveReservation(databaseUrl: string, live: LiveExecutor, key: HostedSendKey, command: Send, issuedAt: string) {
  const chain = command.kind === "bridge" ? command.fromChainKey : command.chainKey;
  if (!live.config.enabledChainKeys.has(chain) || (command.kind === "bridge" && !live.config.enabledChainKeys.has(command.toChainKey))) return null;
  const family = chainByKey(chain)?.chain.kind;
  const sender = family === "evm" ? live.signer.evmAddress() : family === "solana" ? live.signer.solanaAddress() : null;
  const requested = command.kind === "bridge" ? command.sender : command.kind === "swap" ? command.taker : sender;
  if (!sender || !requested || addressKey(chain, sender) !== addressKey(chain, requested)) return null;
  const pool = await poolFor(databaseUrl);
  const day = today();
  const destinationFamily = command.kind === "bridge" ? chainByKey(command.toChainKey)?.chain.kind : null;
  const result = await pool.query<{ address: string; destination: string | null; usd: number; limits: unknown; document: unknown; approved: boolean }>(
    `SELECT wa.address, dest.address AS destination, s.usd, a.limits, p.document, EXISTS (
       SELECT 1 FROM approvals ap WHERE ap.agent_id = s.agent_id AND ap.idempotency_key = s.idempotency_key
       AND ap.status = 'claimed' AND ap.command = $10::jsonb AND ap.expires_at > now()
     ) AS approved
     FROM agent_spends s JOIN agents a ON a.id = s.agent_id AND a.wallet_id = s.wallet_id AND a.revoked_at IS NULL
     JOIN accounts acc ON acc.id = s.account_id AND acc.status = 'active'
     JOIN wallets w ON w.id = s.wallet_id AND w.level = 'enclave' AND w.live AND w.status = 'active'
     JOIN policies p ON p.wallet_id = w.id JOIN wallet_addresses wa ON wa.wallet_id = w.id AND wa.family = $8
     LEFT JOIN wallet_addresses dest ON dest.wallet_id = w.id AND dest.family = $11
     WHERE s.agent_id = $1 AND s.idempotency_key = $2 AND s.account_id = $3 AND s.wallet_id = $4
       AND s.binding = $5 AND s.state = 'reserved' AND s.reserved_at = $6::timestamptz AND s.day = $7::date
       AND w.turnkey_sub_org_id = $9`,
    [key.agentId, key.idempotencyKey, key.accountId, key.walletId, bindingOf(command), issuedAt, day, family, live.organization, JSON.stringify(command), destinationFamily],
  );
  const row = result.rows[0];
  if (!row || addressKey(chain, row.address) !== addressKey(chain, sender) || !Number.isFinite(row.usd) || row.usd <= 0) return null;
  const limits = storedLimitsSchema.safeParse(row.limits);
  const policy = storedPolicySchema.safeParse(row.document);
  if (!limits.success || !policy.success) return null;
  const agent = { ...key, limits: limits.data, policy: policy.data, live: true, walletStatus: "active" };
  const addresses = destinationFamily && row.destination ? [{ family: destinationFamily, address: row.destination }] : [];
  if (denyReason(agent, command, addresses) || perTxRefusal(agent, row.usd, "") || await dailyRefusal(pool, agent, { day, usd: 0 })) return null;
  const recipient = await recipientDecision(pool, agent, command);
  if (recipient.kind === "refused" || (!row.approved && (recipient.kind === "approval" || thresholdReason(agent, row.usd, "")))) return null;
  return { sender, usd: row.usd };
}

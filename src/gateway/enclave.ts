import type { FastifyBaseLogger, FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { audit, inTransaction } from "./accounts.js";
import type { GatewayConfig } from "./config.js";
import { perMinute, requireSession } from "./http.js";
import { addPasskey, assertionPayload, backupAuthenticators, REFUSED_STATUS, registrationOptions, registrationPayload, verifyStepUp } from "./passkeys.js";
import { storedPolicySchema } from "./policy.js";
import { allowPoliciesMatch, DELEGATE_USER_NAME, expectedPolicies, TurnkeyNotSubmitted, turnkeyTransports, verifyDelegation, type CreatedSubOrg, type CreateOutcome, type DelegationConfig, type NotSubmittedReason, type TurnkeyParent, type RootAuthenticator } from "./turnkey.js";
import { existingAuthenticator } from "./existing-authenticator.js";
import { randomUUID } from "node:crypto";

const walletParam = z.object({ id: z.uuid() });
const createBody = z.object({ credential: registrationPayload, label: z.string().trim().min(1).max(64), assertion: assertionPayload.optional() }).strict();

const reuseBody = z.object({ credentialId: assertionPayload.shape.id, assertion: assertionPayload, label: createBody.shape.label.optional() }).strict();

class EnclaveClaimed extends Error {}

const NOT_SUBMITTED_STATUS: Record<NotSubmittedReason, number> = { turnkey_refused: 502, turnkey_unreachable: 503 };
const CREATE_POLLS = 3;

type EnclaveRow = {
  id: string;
  status: string;
  turnkey_sub_org_id: string | null;
  turnkey_wallet_id: string | null;
  turnkey_owner_user_id: string | null;
  turnkey_delegate_user_id: string | null;
  root_credential_id: string | null;
  reuse_claim_id: string | null;
  turnkey_activity_id: string | null;
  lease_expired: boolean;
  unrecorded_claim_expired: boolean;
  document: unknown;
  solana: string | null;
};

async function enclaveWallet(pool: pg.Pool | pg.PoolClient, accountId: string, walletId: string): Promise<EnclaveRow | null> {
  const found = await pool.query<EnclaveRow>(
    `SELECT w.id, w.status, w.turnkey_sub_org_id, w.turnkey_wallet_id, w.turnkey_owner_user_id, w.turnkey_delegate_user_id, w.root_credential_id, w.reuse_claim_id, w.turnkey_activity_id, p.document,
       w.root_claimed_at < now() - interval '2 minutes' AS lease_expired,
       w.root_claimed_at < now() - interval '24 hours' AS unrecorded_claim_expired,
       (SELECT address FROM wallet_addresses a WHERE a.wallet_id = w.id AND a.family = 'solana') AS solana
     FROM wallets w JOIN policies p ON p.wallet_id = w.id WHERE w.id = $1 AND w.account_id = $2 AND w.level = 'enclave'`,
    [walletId, accountId],
  );
  return found.rows[0] ?? null;
}

type Claim = { id: string; credentialId: string; reuseId: string | null };

async function recordSubOrg(pool: pg.Pool, accountId: string, { id: walletId, credentialId, reuseId }: Claim, created: CreatedSubOrg): Promise<void> {
  await inTransaction(pool, async (client) => {
    const recorded = await client.query(
      "UPDATE wallets SET turnkey_sub_org_id = $3, turnkey_wallet_id = $4, turnkey_owner_user_id = $5, reuse_claim_id = NULL WHERE id = $1 AND root_credential_id = $2 AND turnkey_sub_org_id IS NULL AND reuse_claim_id IS NOT DISTINCT FROM $6",
      [walletId, credentialId, created.subOrganizationId, created.walletId, created.ownerUserId, reuseId],
    );
    if (recorded.rowCount === 1) {
      await client.query("INSERT INTO wallet_addresses (wallet_id, family, address) VALUES ($1, 'evm', $2), ($1, 'solana', $3)", [walletId, created.evm, created.solana]);
      await audit(client, { accountId, walletId, actor: "user", action: "wallet.enclave_created", detail: { subOrganizationId: created.subOrganizationId } });
      return;
    }
    const current = await client.query<{ turnkey_sub_org_id: string | null }>("SELECT turnkey_sub_org_id FROM wallets WHERE id = $1", [walletId]);
    if (current.rows[0]?.turnkey_sub_org_id !== created.subOrganizationId) throw new Error("enclave claim lost");
  });
}

async function releaseClaim(pool: pg.Pool, accountId: string, { id: walletId, credentialId, reuseId }: Claim, reason: string): Promise<void> {
  await inTransaction(pool, async (client) => {
    const released = await client.query("UPDATE wallets SET root_credential_id = NULL, root_claimed_at = NULL, turnkey_activity_id = NULL, reuse_claim_id = NULL WHERE id = $1 AND root_credential_id = $2 AND turnkey_sub_org_id IS NULL AND reuse_claim_id IS NOT DISTINCT FROM $3", [walletId, credentialId, reuseId]);
    if (released.rowCount !== 1 || reuseId) return;
    await client.query("DELETE FROM passkeys WHERE credential_id = $1 AND account_id = $2", [credentialId, accountId]);
    await audit(client, { accountId, walletId, actor: "system", action: "passkey.removed", detail: { credentialId, reason } });
  });
}

function outcomeUnknown(log: FastifyBaseLogger, error: unknown): CreateOutcome {
  log.error({ err: error }, "turnkey create outcome unknown");
  return { state: "pending" };
}

type Settled = "free" | "enclave_exists" | "enclave_in_progress" | "enclave_conflict";

async function applyOutcome(pool: pg.Pool, accountId: string, claim: Claim, outcome: CreateOutcome): Promise<Settled> {
  if (outcome.state === "pending") return "enclave_in_progress";
  if (outcome.state === "failed") {
    await releaseClaim(pool, accountId, claim, outcome.status);
    return "free";
  }
  await recordSubOrg(pool, accountId, claim, outcome.created);
  return "enclave_exists";
}

async function settleClaim(pool: pg.Pool, turnkey: TurnkeyParent | null, accountId: string, wallet: EnclaveRow, log: FastifyBaseLogger): Promise<Settled> {
  if (wallet.turnkey_sub_org_id) return "enclave_exists";
  const credentialId = wallet.root_credential_id;
  if (!credentialId) return "free";
  const claim = { id: wallet.id, credentialId, reuseId: wallet.reuse_claim_id };
  if (!turnkey) return "enclave_in_progress";
  if (wallet.turnkey_activity_id) return applyOutcome(pool, accountId, claim, await turnkey.subOrganizationActivity(wallet.turnkey_activity_id, 1).catch((error: unknown) => outcomeUnknown(log, error)));
  if (!wallet.lease_expired) return "enclave_in_progress";
  const lookup = await turnkey.findSubOrganizations(credentialId, claim.reuseId ?? undefined);
  if (lookup.state === "truncated" || lookup.found.length > 1) return "enclave_conflict";
  if (lookup.found[0]) return applyOutcome(pool, accountId, claim, { state: "completed", created: lookup.found[0] });
  if (!wallet.unrecorded_claim_expired) return "enclave_in_progress";
  await releaseClaim(pool, accountId, claim, "unrecorded_create_never_landed");
  return "free";
}

export type EnclaveDeps = { config: GatewayConfig; pool: pg.Pool; turnkey: TurnkeyParent | null; delegation: DelegationConfig | null };

export function registerEnclaveRoutes(app: FastifyInstance, deps: EnclaveDeps): void {
  const { config, pool } = deps;
  const binding = (walletId: string) => `enclave:${walletId}`;

  app.post("/api/wallets/:id/enclave/options", { config: perMinute(10) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    const params = walletParam.safeParse(request.params);
    const wallet = params.success ? await enclaveWallet(pool, session.accountId, params.data.id) : null;
    if (!wallet) return reply.code(404).send({ error: "not_found" });
    const settled = await settleClaim(pool, deps.turnkey, session.accountId, wallet, request.log);
    if (settled !== "free") return reply.code(409).send({ error: settled });
    return registrationOptions(pool, config, session, binding(wallet.id));
  });

  const create = (reuse: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    if (!deps.turnkey) return reply.code(503).send({ error: "enclave_unavailable" });
    const turnkey = deps.turnkey;
    const params = walletParam.safeParse(request.params);
    const body = (reuse ? reuseBody : createBody).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: "invalid_request" });
    const wallet = await enclaveWallet(pool, session.accountId, params.data.id);
    if (!wallet) return reply.code(404).send({ error: "not_found" });
    const settled = await settleClaim(pool, turnkey, session.accountId, wallet, request.log);
    if (settled !== "free") return reply.code(409).send({ error: settled });
    const data = body.data;
    let authenticator: RootAuthenticator | undefined;
    const reuseId = "credentialId" in data ? randomUUID() : null;
    const claimRoot = async (client: pg.PoolClient, root: RootAuthenticator) => {
      const claimed = await client.query("UPDATE wallets SET root_credential_id = $2, root_claimed_at = now(), reuse_claim_id = $3 WHERE id = $1 AND root_credential_id IS NULL AND turnkey_sub_org_id IS NULL", [wallet.id, root.credentialId, reuseId]);
      if (claimed.rowCount !== 1) throw new EnclaveClaimed();
      authenticator = root;
    };
    try {
      if ("credentialId" in data) {
        const { credentialId, assertion } = data;
        if (assertion.id !== credentialId) return reply.code(403).send({ error: "step_up_failed" });
        const approved = await verifyStepUp(pool, config, session.accountId, { kind: "enclave.create", walletId: wallet.id, credentialId }, assertion);
        if (approved !== true) return reply.code(403).send({ error: "step_up_failed", detail: approved });
        await inTransaction(pool, async (client) => {
          const keys = await client.query<{ public_key: Buffer; label: string }>(
            "SELECT public_key, label FROM passkeys WHERE credential_id = $1 AND account_id = $2 AND revoked_at IS NULL FOR UPDATE",
            [credentialId, session.accountId],
          );
          const key = keys.rows[0];
          if (!key) return;
          const provisional = await client.query("SELECT 1 FROM wallets WHERE root_credential_id = $1 AND turnkey_sub_org_id IS NULL AND reuse_claim_id IS NULL", [credentialId]);
          if (provisional.rowCount) throw new EnclaveClaimed();
          await claimRoot(client, existingAuthenticator(config, credentialId, key.public_key, data.label ?? key.label));
        });
        if (!authenticator) return reply.code(403).send({ error: "step_up_failed" });
      } else {
        const { credential, label } = data;
        const result = await addPasskey(pool, config, { accountId: session.accountId, payload: credential, label, assertion: data.assertion ?? null, binding: binding(wallet.id) }, (client, registration) =>
          claimRoot(client, {
            name: label,
            challenge: registration.challenge,
            credentialId: registration.credentialId,
            clientDataJson: credential.response.clientDataJSON,
            attestationObject: credential.response.attestationObject,
            transports: turnkeyTransports(credential.response.transports),
          }),
        );
        if ("refused" in result) return reply.code(REFUSED_STATUS[result.refused]).send({ error: result.refused, detail: result.detail });
        if (!authenticator) throw new Error("missing enclave root");
      }
    } catch (error) {
      if (error instanceof EnclaveClaimed) return reply.code(409).send({ error: "enclave_in_progress" });
      throw error;
    }
    const credentialId = authenticator.credentialId;
    const claim = { id: wallet.id, credentialId, reuseId };
    let submitted: Awaited<ReturnType<TurnkeyParent["submitSubOrganization"]>>;
    try {
      submitted = await turnkey.submitSubOrganization({
        name: `whale-${wallet.id}`,
        ...(claim.reuseId ? { walletName: claim.reuseId } : {}),
        authenticator,
      });
    } catch (error) {
      if (!(error instanceof TurnkeyNotSubmitted)) {
        outcomeUnknown(request.log, error);
        return reply.code(409).send({ error: "enclave_in_progress" });
      }
      await releaseClaim(pool, session.accountId, claim, error.reason);
      return reply.code(NOT_SUBMITTED_STATUS[error.reason]).send({ error: error.reason, detail: error.message });
    }
    await pool.query("UPDATE wallets SET turnkey_activity_id = $3 WHERE id = $1 AND root_credential_id = $2 AND turnkey_sub_org_id IS NULL AND reuse_claim_id IS NOT DISTINCT FROM $4", [wallet.id, credentialId, submitted.activityId, claim.reuseId]);
    const outcome = submitted.outcome.state === "pending" ? await turnkey.subOrganizationActivity(submitted.activityId, CREATE_POLLS).catch((error: unknown) => outcomeUnknown(request.log, error)) : submitted.outcome;
    const settledCreate = await applyOutcome(pool, session.accountId, claim, outcome);
    if (outcome.state === "failed") return reply.code(502).send({ error: "turnkey_refused", detail: outcome.status });
    if (settledCreate !== "enclave_exists") return reply.code(409).send({ error: settledCreate });
    return reply.code(201).send({ walletId: wallet.id, next: "delegate" });
  };

  app.post("/api/wallets/:id/enclave", { config: perMinute(5) }, create(false));
  app.post("/api/wallets/:id/enclave/existing", { config: perMinute(5) }, create(true));

  app.get("/api/wallets/:id/enclave/delegation", { config: perMinute(10) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    if (!deps.turnkey || !deps.delegation) return reply.code(503).send({ error: "enclave_unavailable" });
    const params = walletParam.safeParse(request.params);
    const wallet = params.success ? await enclaveWallet(pool, session.accountId, params.data.id) : null;
    if (!wallet?.turnkey_sub_org_id || !wallet.turnkey_wallet_id || !wallet.solana) return reply.code(404).send({ error: "not_found" });
    const state = await deps.turnkey.readSubOrganization(wallet.turnkey_sub_org_id);
    const delegate = state.users.find((user) => user.apiPublicKeys.some((key) => key.toLowerCase() === deps.delegation?.delegatePublicKey));
    const policy = storedPolicySchema.parse(wallet.document);
    const policies = delegate ? expectedPolicies({ delegateUserId: delegate.userId, walletId: wallet.turnkey_wallet_id, solanaAddress: wallet.solana, policy, config: deps.delegation }) : null;
    const ownerCredentialIds = state.users.find((user) => user.userId === wallet.turnkey_owner_user_id)?.credentialIds ?? [];
    const policiesInPlace = policies !== null && allowPoliciesMatch(state.policies, policies);
    const stalePolicyIds = policies !== null && !policiesInPlace ? state.policies.flatMap((entry) => (entry.effect === "EFFECT_ALLOW" && entry.policyId ? [entry.policyId] : [])) : [];
    const inSync =
      delegate !== undefined &&
      delegate.userId === wallet.turnkey_delegate_user_id &&
      wallet.turnkey_owner_user_id !== null &&
      wallet.root_credential_id !== null &&
      !("problems" in verifyDelegation(state, { ownerUserId: wallet.turnkey_owner_user_id, rootCredentialId: wallet.root_credential_id, delegatePublicKey: deps.delegation.delegatePublicKey, expected: () => policies ?? [] }));
    return {
      inSync,
      delegatePolicyIds: delegate ? state.policies.flatMap((entry) => (entry.policyId && entry.consensus.includes(delegate.userId) ? [entry.policyId] : [])) : [],
      subOrganizationId: wallet.turnkey_sub_org_id,
      ownerUserId: wallet.turnkey_owner_user_id,
      ownerCredentialIds,
      missingAuthenticators: await backupAuthenticators(pool, session.accountId, ownerCredentialIds),
      delegateUser: { userName: DELEGATE_USER_NAME, apiKeys: [{ apiKeyName: "whale-executor", publicKey: deps.delegation.delegatePublicKey, curveType: "API_KEY_CURVE_P256" }], authenticators: [], oauthProviders: [], userTags: [] },
      delegateUserId: delegate?.userId ?? null,
      policies,
      policiesInPlace,
      stalePolicyIds,
    };
  });

  app.post("/api/wallets/:id/enclave/resync", { config: perMinute(10) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    if (!deps.turnkey || !deps.delegation) return reply.code(503).send({ error: "enclave_unavailable" });
    const delegation = deps.delegation;
    const params = walletParam.safeParse(request.params);
    const wallet = params.success ? await enclaveWallet(pool, session.accountId, params.data.id) : null;
    if (!wallet || wallet.status !== "active" || !wallet.turnkey_sub_org_id || !wallet.turnkey_wallet_id || !wallet.turnkey_owner_user_id || !wallet.root_credential_id || !wallet.solana) {
      return reply.code(404).send({ error: "not_found" });
    }
    const { turnkey_wallet_id: turnkeyWalletId, solana } = wallet;
    const policy = storedPolicySchema.parse(wallet.document);
    const verdict = verifyDelegation(await deps.turnkey.readSubOrganization(wallet.turnkey_sub_org_id), {
      ownerUserId: wallet.turnkey_owner_user_id,
      rootCredentialId: wallet.root_credential_id,
      delegatePublicKey: delegation.delegatePublicKey,
      expected: (delegateUserId) => expectedPolicies({ delegateUserId, walletId: turnkeyWalletId, solanaAddress: solana, policy, config: delegation }),
    });
    if ("problems" in verdict) return reply.code(409).send({ error: "delegation_not_safe", problems: verdict.problems });
    if (verdict.delegateUserId !== wallet.turnkey_delegate_user_id) return reply.code(409).send({ error: "delegation_not_safe", problems: ["the delegate must be the one approved at activation"] });
    await audit(pool, { accountId: session.accountId, walletId: wallet.id, actor: "user", action: "wallet.delegation_resynced", detail: { delegateUserId: verdict.delegateUserId } });
    return { walletId: wallet.id, inSync: true };
  });

  app.post("/api/wallets/:id/enclave/confirm", { config: perMinute(10) }, async (request, reply) => {
    const session = await requireSession(pool, request, reply);
    if (!session) return reply;
    if (!deps.turnkey || !deps.delegation) return reply.code(503).send({ error: "enclave_unavailable" });
    const delegation = deps.delegation;
    const params = walletParam.safeParse(request.params);
    const wallet = params.success ? await enclaveWallet(pool, session.accountId, params.data.id) : null;
    if (!wallet?.turnkey_sub_org_id || !wallet.turnkey_wallet_id || !wallet.turnkey_owner_user_id || !wallet.root_credential_id || !wallet.solana) return reply.code(404).send({ error: "not_found" });
    if (wallet.status !== "pending") return { walletId: wallet.id, status: wallet.status };
    const { turnkey_wallet_id: turnkeyWalletId, solana } = wallet;
    const policy = storedPolicySchema.parse(wallet.document);
    const state = await deps.turnkey.readSubOrganization(wallet.turnkey_sub_org_id);
    const verdict = verifyDelegation(state, {
      ownerUserId: wallet.turnkey_owner_user_id,
      rootCredentialId: wallet.root_credential_id,
      delegatePublicKey: delegation.delegatePublicKey,
      expected: (delegateUserId) => expectedPolicies({ delegateUserId, walletId: turnkeyWalletId, solanaAddress: solana, policy, config: delegation }),
    });
    if ("problems" in verdict) {
      await audit(pool, { accountId: session.accountId, walletId: wallet.id, actor: "system", action: "wallet.delegation_refused", detail: { problems: verdict.problems } });
      return reply.code(409).send({ error: "delegation_not_safe", problems: verdict.problems });
    }
    const activated = await pool.query("UPDATE wallets SET turnkey_delegate_user_id = $2, status = 'active' WHERE id = $1 AND status = 'pending'", [wallet.id, verdict.delegateUserId]);
    if (activated.rowCount === 1) await audit(pool, { accountId: session.accountId, walletId: wallet.id, actor: "user", action: "wallet.activated", detail: { delegateUserId: verdict.delegateUserId } });
    return { walletId: wallet.id, status: "active" };
  });
}

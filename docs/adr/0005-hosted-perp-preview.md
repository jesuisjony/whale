# ADR 0005 · Hosted perpetual order previews

**Accepted for design on 2026-12-17** by Codex under [delegated review](https://github.com/jesuisjony/binah/blob/main/fleet/DECISIONS.md#custody17) for #139 and #140. Implementation remains limited to unsigned, non-executable simulation. This decision changes no Turnkey policy, deployed resource, chain enrollment or operating permission. Review again before changing the venue, custody provider, grant scope, policy semantics or trust boundaries.

## Boundary

A signed but unsent live order can be submitted by anyone with the payload. The hosted gateway must never receive a transferable signature or an agent credential. The approved preview returns only a fixed simulated receipt. Keep HyperCore out of `HOSTED_CHAINS` even when both preview flags are enabled. A preview cannot satisfy the signed dry-run criterion of #139.

## Custody design

These requirements govern any future proposal to implement custody. No component of the simulator performs this ceremony.

1. **Consent.** The owner separately reviews the exact tenant, trading account, venue environment, agent identity, grant revision, markets, expiry and limits. A trusted master-account ceremony would authorize `approveAgent` with fresh owner consent. Neither the agent nor a gateway request may authorize or widen the relationship. The master credential remains outside agent custody. Independently check the venue binding before activation. A missing or ambiguous confirmation leaves the grant suspended.
2. **Isolation.** A dedicated custody service would hold a distinct non-exportable agent for each tenant, trading account, venue environment and grant revision. Store only an opaque reference and audited consent and policy metadata in the control plane. Never reuse an agent or give the gateway generic signing capability. Bind authorization to the authenticated tenant and independently resolved grant, never to caller-provided policy.
3. **Admission.** Restrict any future Turnkey typed-data policy to the `Exchange` domain and `Agent` primary type with the intended venue and grant binding. Reject general signing, delegation changes, funding, transfers and withdrawals. The typed digest alone cannot prove order semantics. An independent policy component must decode the canonical action, enforce market, order, isolated leverage, sell and remaining spend rules, and bind its decision to the exact action, tenant, account, environment, revision, expiry and nonce. Reject missing bounds. Recheck authority at use. Require durable replay protection and reservation reconciliation across restarts. Keep combined leverage and order submission blocked until #191 has trusted settlement evidence.
4. **Revocation and rollback.** Suspend locally first, invalidate queued requests and stop admission. Revoke at the venue through the separate owner ceremony. Verify removal independently and reconcile outstanding orders and reservations. Revocation alone cannot establish non-execution. Preserve holds on uncertainty. Retire the old reference permanently. Issue a replacement only after confirmed revocation and reconciliation, with a fresh revision, agent and owner consent. If verification fails, keep access suspended and leave both preview flags off.

## Review evidence and remaining gates

The [gateway policy](../../src/gateway/policy.ts) excludes HyperCore. The [action guard](../../src/signing-policy/tradable-action.ts) rejects master delegation, and the [sandbox tests](../../test/hosted-perp-sandbox.test.ts) verify the restricted output and flag boundary. The [lifecycle rehearsal](../../test/hosted-sandbox.test.ts) exercises tenant separation and retirement before rotation. These tests cover local behavior only.

Before any separately authorized signed dry run, require independent evidence of an isolated non-production venue, authenticated master consent, enforced custody restrictions, durable replay protection, venue revocation and recovery. An executable signature must never cross the isolation boundary. #80 remains a separate gate for any live rollout.

## Sandbox rehearsal

Use isolated sandbox custody for hosted experiments. The test models an owner-approved grant with an opaque, single-tenant agent reference and a private copy of policy. A pending revocation suspends access immediately. Confirmed revocation retires the reference and permits a fresh revision. Pending requests are checked again at use. No key or transferable order is created.

This in-memory simulation cannot establish process isolation, persistence, venue revocation or approval authenticity. No hosted chain enrollment is authorized.

## Decision for the isolated simulator

Accepted for offline simulation only under [the delegated decision](https://github.com/jesuisjony/binah/blob/main/fleet/DECISIONS.md#whale). The design approval above grants no custody access or signing authority. The production hosted chain list and Turnkey policy stay unchanged.

For local fixture work, set both `WHALE_HOSTED_PERP_SANDBOX` and `WHALE_HOSTED_PERP_PREVIEW` to the exact string `true`. Leave `WHALE_BROADCAST` unset or false. Import `HostedPerpSandbox` from `src/signing-policy/hosted-perp-sandbox.ts`. Trusted setup supplies a private copy of a fixture `PreviewGrant` per tenant and revision, including expiry in epoch milliseconds, market, maxOrderUsd, maxLeverage and sellLimits in native policy units. Missing bounds refuse the preview. Never use a grant supplied by the request.

Call `preview(tenant, request)` with the trusted tenant and a unique id, matching revision, explicit `dry_run` mode, isolated leverage and a synthetic order. The local harness launches a fresh Node process with an empty environment, read access limited to its own modules and no child process or filesystem write permission. It checks the proposed leverage and order independently and returns a fixed simulation receipt. No credential, typed data, executable signature, transport or live venue is involved. Call `revoke()` to retire the instance. The replay cache lasts only for that instance.

Run `pnpm run build && node --test dist/test/hosted-perp-sandbox.test.js` to exercise this flow. The Node permission model does not guarantee network isolation against malicious code. Run only the trusted fixture harness. No gateway route, venue authorization, persistent replay store or signed dry run is provided. These remain separate gates in #139 and #80.

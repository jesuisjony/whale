# ADR 0005 · Hosted perpetual order previews

Proposed for owner and security review under #139. No Turnkey policy or deployed resource changes accompany this proposal.

## Boundary

The hosted gateway must not receive a transferable signature or an agent credential. A signed but unsent live order can be submitted by anyone with the payload. The preview path therefore uses an isolated simulator. Its only output is a non-executable receipt. Do not add HyperCore to the general hosted chain list until the owner has approved the custody model, venue authorization and revocation tests. The preview capability is independent of general chain enrollment and defaults off.

## Proposed lifecycle

The owner reviews and approves the scoped agent relationship in a separate trusted ceremony. The proposed agent belongs to one tenant and venue environment. A dedicated custody service holds non-exportable signing material. The application records only a grant reference, scope, revision, owner consent and lifecycle state. Never reuse an agent across tenants. Rotation suspends the old grant before issuing a replacement. Revoke at the venue, confirm revocation independently, invalidate outstanding requests and reject uncertain states. Loss of authority, expiry or a mismatched revision stops the workflow.

A future Turnkey proposal would restrict the typed-data domain to Exchange and primary type to Agent, require the reviewed venue and grant binding, and exclude funding, transfers, withdrawals, delegation changes and general message signing. A typed-data digest alone cannot enforce order bounds. An independent policy component must decode the canonical action, check asset, account, order, leverage, sell limits and remaining spend, then bind the authorized intent to the exact request before custody acts. The caller may not supply the policy or the grant status.

## Test and approval boundary

The offline preflight checks explicit dry-run mode, a current grant, a matching market, complete limits and the existing order policy. It accepts no transport. The offline preflight cannot sign or post. Production integration still requires a reviewed owner approval flow, custody isolation, tenant separation, replay and revocation tests, and a demonstrably non-executable signing sandbox. Combined leverage and order requests require separate resolution of #191. Any live rollout remains subject to #80.

## Sandbox rehearsal

Use isolated sandbox custody for hosted experiments. The test models an owner-approved grant with an opaque, single-tenant agent reference and a private copy of policy. A pending revocation suspends access immediately. Confirmed revocation retires the reference and permits a fresh revision. Pending requests are checked again at use. No key or transferable order is created.

This in-memory simulation cannot establish process isolation, persistence, venue revocation or approval authenticity. A real sandbox needs an independently verified, non-production venue boundary and separate human review of master approval, custody and Turnkey policy. No hosted chain enrollment is authorized.

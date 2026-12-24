# Deployment evidence for issue 80

## Go/no-go checklist

**Recommendation for #80 — NO-GO.** Keep live execution disabled. No combination of records or automated checks authorizes signing or a deployment. A complete report supports a separate human decision only.

- [ ] Confirm the candidate commit, configuration and deployment target. Record distinct references for every check below in a private report.
- [ ] Reproduce route checks in isolated staging without signing, broadcasting or moving funds. Record the tested build and the observed outcome for each route.
- [ ] Reconcile each affected delegation with today's policy. An unknown policy version, missing remediation or unresolved exposure blocks approval.
- [ ] Review each referenced record independently and resolve every discrepancy. Treat a new build, changed configuration or policy change as invalidating previous approval.
- [ ] Obtain separate owner authorization before reconsidering the live prohibition. Until then, retain the offline configuration even after a complete review.

## Private review format

For each planned deployment, an operator should record private review references and run `node scripts/release-evidence.mjs FILE REVISION DEPLOYMENT` against the exact candidate commit and deployment name. The check is offline and has no activation path.

The JSON object contains `revision`, `deployment` and a `reviews` array. Each row repeats the revision and deployment, records the check name in `check`, includes a reviewer and a private evidence reference in `reviewer` and `evidence`, and records the reviewed outcome in `result`. Only a unique `passed` row satisfies a check. Do not put credentials, account details, transaction contents or operational values in the file.

| Check | Evidence a reviewer must inspect |
| --- | --- |
| network-coverage | Verify that live scope includes Base, Optimism and Scroll. Confirm that Blast remains retired and Turnkey excludes zkSync. Check effective network configuration and fee coverage. Preserve historical Blast reads. |
| jupiter-route | Staging dry-run report for a direct route |
| jupiter-shared-accounts | Separate staging dry-run report for a shared-accounts route |
| kyber | Staging dry-run report for the supported Kyber path |
| delegation-review | Review of every affected legacy delegation against the current policy, including any remediation record |
| live-disabled | Verify that `WHALE_BROADCAST` is off and hosted sends, executor submission and bridge broadcast are disabled. Check actual effective configuration. |
| enclave-coverage | Confirm that Turnkey enclave signing includes Base, Optimism and Scroll. Verify that the executor enforces the calldata cap and L1 fee budget through `assertEvmFee`. |
| router-review | Review independent asset and output checks for #187. Require evidence that any unresolved path is excluded. |
| accounting-review | Review #191 against failure and retry cases. Require evidence that unresolved paths remain disabled. |
| onboarding-parity | Verify serving revisions, network picker, historical reads and staging pairing as described under #373 below. |
| public-probes | Public and staging metadata, dashboard shell, market and quote observations. Compare against the actual serving revision. |
| testnet | Public testnet chain identity and unsigned simulation outcomes. Record any missing end-to-end evidence separately. |
| evm-fork | Pinned finalized block and matching isolated EVM reads with local submission disabled. |
| solana-clone | Source account state and matching cloned state in the isolated validator. |
| atomic-settlement | Independent recipient and revert evidence, or verified exclusion of all unsupported routes. |
| rollback-rehearsal | Timed staging stop, reconciliation and restoration of the last known disabled configuration. |

Missing, stale, failed or conflicting records block the review. The script checks the completeness of references only. A reviewer must verify their authenticity and contents. Passing the check cannot authorize deployment or close the issue on its own.

Use exactly the named checks. Reports prepared under the older checklist require fresh review. Give each a distinct reference, using section anchors for separate findings in the same report. Unknown records and references repeated after trimming whitespace fail validation. The same human may examine multiple records.

For v0.2.0, #349 retired Blast while preserving historical reads. #352 checks enabled rollup fee coverage at boot. Neither proves the deployment configuration. In [Decision D53](https://github.com/jesuisjony/binah/blob/main/fleet/DECISIONS.md#whale-l1-chains-included), Jhonny accepted the residual risk in #194 for Base, Optimism and Scroll. The executor’s limits do not bound calldata inside the enclave. Keep `WHALE_BROADCAST` off until #80 passes and Jhonny gives written sign-off for the live test. Check `DISABLED_CHAINS` against effective configuration, including overrides. Require separate human review of #187 and #191 before relying on those paths. A release tag, a synthetic receipt or a successful workflow cannot replace staging or delegation evidence.

## Onboarding networks for issue 373

The [GitHub deployment record](https://api.github.com/repos/jesuisjony/whale/deployments/7917068373) reports success for `18b4141e65f3ad7abc6ffd2d08b80acb1a1b00ef` on November 19, 2026. At that revision the gateway returned all hosted chains, including Blast, from `/api/meta`. The dashboard used that list directly for the wallet editor. The record alone cannot identify the revision currently serving either component.

At `0a7985a` the gateway filters Blast from that list. The dashboard still uses the metadata. The PostgreSQL onboarding test checks the gateway response against a new wallet's default policy. The retired-network test checks historical chain lookup.

For staging, record the gateway and dashboard revisions separately. Check that the public metadata and network picker omit Blast. Pair an agent with its first test wallet and compare its initial policy with the full supported list returned by the gateway. Confirm historical Blast records remain readable. Record redacted results and private evidence references without pairing codes or account identifiers. Do not sign or enable live operation.

## Dec 17 go-live runbook

[Decision D41](https://github.com/jesuisjony/binah/blob/main/fleet/DECISIONS.md#readiness17) remains NO-GO.

Railway reported the production gateway, executor and staging gateway at `45d873d`. Both public shells referenced `index-BbZ0JMSg.js`. Both metadata responses omitted Blast and reported passkey setup configured. The reported readiness run passed all 13 checks. These observations supersede the earlier staging configuration blocker. They do not prove the dashboard source revision, authenticated picker contents or successful passkey wallet creation.

Record end-to-end passkey creation and pairing in an authorized staging session before considering promotion. Keep live execution off.

1. Record the full candidate SHA, service release IDs, dashboard asset manifest and effective policy revision privately. Confirm each service is actually serving the reviewed artifacts. Stop on unknown or mismatched versions. Capture a restorable disabled configuration. Keep hosted, executor and bridge submission off throughout rehearsal.
2. Run `source /workspace/.cloud-dev/activate-ci.sh` in Cloud, then `./scripts/verify.sh` from the checkout. Confirm hosted CI, security checks and the test database suite pass at the exact SHA. Test the refusal of unbounded chains, unsigned external approvals, stale feeds, replayed requests and ambiguous settlement. Require a fresh review on any change.
3. Supply synthetic USDC base units through WHALE_PROBE_UNITS, without any account information. Run `node --experimental-strip-types scripts/readiness.mjs` on Node 22 or newer, or dispatch the read-only-readiness workflow on main with the units input. Save only the categories. This reads health, dashboard shells, metadata, Hyperliquid market lists, LI.FI chain metadata and Kyber and Jupiter quotes. A shell cannot prove the picker contents. A general quote cannot establish the shared-accounts instruction variant. Treat unavailable, denied and mismatched responses as missing evidence.
4. Repeat the testnet and fork checks for the candidate. Match canonical chain identities and pinned state before interpreting results. Require an unsigned public simulation, isolated execution and state comparison for every proposed chain. Missing test funds or signing authority do not justify using production. Reject unrelated simulations as proof of a route. Record limitations separately.
5. In staging, use a disposable, authorized test tenant. Verify the onboarding checks above, denied cross-tenant access, duplicate request handling and immediate revocation. Exercise both Jupiter instruction families and Kyber through the actual staging policy in dry-run mode. Compare decoded input, destination and output against the request. Require unsupported signer requests to fail before signing. No private keys or transmitted signatures are part of this procedure.
6. Review delegation history and affected network exclusions. Confirm a route without proven atomic delivery cannot execute. For an ambiguous outcome, retain reservations through restart and rollover. Reconcile independently before considering another attempt. Rehearse the stop procedure below.
7. Run `node scripts/release-evidence.mjs FILE REVISION DEPLOYMENT`. Inspect every referenced record even after a successful exit. Only complete, current and consistent evidence permits reconsideration as GO-pending-live-test. Jhonny must separately approve the live test. This document cannot authorize activation.

## Proposed owner-operated live test

For Jhonny's review only. Do not proceed under the rehearsal authorization.

| Step | What it proves | Stop condition |
| --- | --- | --- |
| Freeze the reviewed build and obtain written approval specifying a single eligible route, private limits, recipient, operator and rollback owner. Compare a fresh read-only quote and simulation with the approved scope. | The approval covers this build and exact intent. | Any drift, expired evidence or missing observer. |
| Have the authorized operator review the final decoded intent and approve the scoped canary once through the normal approval interface. Keep all other routes excluded. Record the request reference privately. | The real approval and deduplication boundaries work. | Any unexpected prompt, recipient, fee, scope or ambiguous response. Never retry an uncertain request. |
| Independently compare final chain and venue records, recipient delivery, fees, ledger and pending reservations. End the test even after a match. | The outcome reconciles across every system. | Missing finality, duplicate debit, short delivery or telemetry loss. |

**Rollback.** Stop intake and disable submission at every service. Suspend the grant, revoke the test session and verify denial with a dry run. Restore the recorded disabled configuration and known-good artifacts. Confirm health and the denial path independently. Preserve reservations for unresolved requests and compare against authoritative receipts. Rollback cannot reverse a finalized transfer. Escalate discrepancies to Jhonny, retain private evidence and require a new review before any retry.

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
| network-coverage | Verify that Base, Optimism, Blast and Scroll are excluded from live scope. Check effective network configuration and fee coverage. Preserve historical Blast reads. |
| jupiter-route | Staging dry-run report for a direct route |
| jupiter-shared-accounts | Separate staging dry-run report for a shared-accounts route |
| kyber | Staging dry-run report for the supported Kyber path |
| delegation-review | Review of every affected legacy delegation against the current policy, including any remediation record |
| live-disabled | Verify that `WHALE_BROADCAST` is off and hosted sends, executor submission and bridge broadcast are disabled. Check actual effective configuration. |
| enclave-coverage | Reject the unbounded calldata exposure in #194. Confirm affected routes stay excluded in delegated policy and executor configuration. |
| router-review | Review independent asset and output checks for #187. Require evidence that any unresolved path is excluded. |
| accounting-review | Review #191 against failure and retry cases. Require evidence that unresolved paths remain disabled. |
| onboarding-parity | Verify serving revisions, network picker, historical reads and staging pairing as described under #373 below. |

Missing, stale, failed or conflicting records block the review. The script checks the completeness of references only. A reviewer must verify their authenticity and contents. Passing the check cannot authorize deployment or close the issue on its own.

Use exactly the named checks. Reports prepared under the older checklist require fresh review. Give each a distinct reference, using section anchors for separate findings in the same report. Unknown records and references repeated after trimming whitespace fail validation. The same human may examine multiple records.

For v0.2.0, #349 retired Blast while preserving historical reads. #352 checks enabled rollup fee coverage at boot. Neither proves the deployment configuration. Retain the exclusions in #80 for live scope. Local fee budgets for Base, Optimism and Scroll do not bound enclave calldata exposure. Check `DISABLED_CHAINS` against effective configuration, including overrides. Require separate human review of #187 and #191 before relying on those paths. A release tag, a synthetic receipt or a successful workflow cannot replace staging or delegation evidence.

## Onboarding networks for issue 373

The [GitHub deployment record](https://api.github.com/repos/jesuisjony/whale/deployments/7917068373) reports success for `18b4141e65f3ad7abc6ffd2d08b80acb1a1b00ef` on November 19, 2026. At that revision the gateway returned all hosted chains, including Blast, from `/api/meta`. The dashboard used that list directly for the wallet editor. The record alone cannot identify the revision currently serving either component.

At `0a7985a` the gateway filters Blast from that list. The dashboard still uses the metadata. The PostgreSQL onboarding test checks the gateway response against a new wallet's default policy. The retired-network test checks historical chain lookup.

For staging, record the gateway and dashboard revisions separately. Check that the public metadata and network picker omit Blast. Pair an agent with its first test wallet and compare the offered networks with Base, Arbitrum and Solana in the default policy. Confirm historical Blast records remain readable. Record redacted results and private evidence references without pairing codes or account identifiers. Do not sign or enable live operation.

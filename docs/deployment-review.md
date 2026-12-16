# Deployment evidence for issue 80

Keep live execution disabled. For each planned deployment, an operator should record private review references and run `node scripts/release-evidence.mjs FILE REVISION DEPLOYMENT` against the exact candidate commit and deployment name. The check is offline and has no activation path.

The JSON object contains `revision`, `deployment` and a `reviews` array. Each row repeats the revision and deployment, records the check name in `check`, includes a reviewer and a private evidence reference in `reviewer` and `evidence`, and records the reviewed outcome in `result`. Only a unique `passed` row satisfies a check. Do not put credentials, account details, transaction contents or operational values in the file.

| Check | Evidence a reviewer must inspect |
| --- | --- |
| network-coverage | Compare the deployment against the issue’s disabled network list and current fee policy. Resolve any discrepancy with the maintainer. |
| jupiter-route | Staging dry-run report for a direct route |
| jupiter-shared-accounts | Separate staging dry-run report for a shared-accounts route |
| kyber | Staging dry-run report for the supported Kyber path |
| delegation-review | Review of every affected legacy delegation against the current policy, including any remediation record |

Missing, stale, failed or conflicting records leave the gate open for investigation. The script checks the completeness of references only. A reviewer must verify their authenticity and contents. Passing the check cannot authorize deployment or close the issue on its own.

Use exactly the five named checks. Give each a distinct reference, using section anchors for separate findings in the same report. Unknown records and references repeated after trimming whitespace fail validation. The same human may examine multiple records.

For v0.2.0, #349 retired Blast while preserving historical reads. #352 checks enabled rollup fee coverage at boot. Neither proves the deployment configuration. Record the maintainer's decision on the older disabled-chain checklist and the #194 enclave calldata exposure. Require separate human review of #187 and #191 before relying on those paths. A release tag, a synthetic receipt or a successful workflow cannot replace staging or delegation evidence.

## Onboarding networks for issue 373

The [GitHub deployment record](https://api.github.com/repos/jesuisjony/whale/deployments/7917068373) reports success for `18b4141e65f3ad7abc6ffd2d08b80acb1a1b00ef` on November 19, 2026. At that revision the gateway returned all hosted chains, including Blast, from `/api/meta`. The dashboard used that list directly for the wallet editor. The record alone cannot identify the revision currently serving either component.

At `0a7985a` the gateway filters Blast from that list. The dashboard still uses the metadata. The PostgreSQL onboarding test checks the gateway response against a new wallet's default policy. The retired-network test checks historical chain lookup.

For staging, record the gateway and dashboard revisions separately. Check that the public metadata and network picker omit Blast. Pair an agent with its first test wallet and compare the offered networks with Base, Arbitrum and Solana in the default policy. Confirm historical Blast records remain readable. Record redacted results and private evidence references without pairing codes or account identifiers. Do not sign or enable live operation.

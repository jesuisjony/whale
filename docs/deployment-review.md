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

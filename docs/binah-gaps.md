# Binah gaps for the wallet

The source is Binah rules v4.6, read on 2026-10-21. Each row names the rule, the state in this tree, and its enforcer. A rule with no enforcer is a gap, not a claim.

| Rule | State in the wallet | Enforcer |
| --- | --- | --- |
| One project directory per product | Done. The directory is the repository root. | This PR stack. Review. |
| File-size ratchet at about 5,000 tokens | Done. Every source file sits at or under the budget. | `scripts/check-file-size.mjs` in the hygiene job |
| Enforced import boundaries | Done for domain, config, engines, the gateway, and the database layer. No static import cycle is allowed. | `scripts/check-boundaries.mjs` in the hygiene job, tested by `test/check-boundaries.test.ts` |
| One fast check command | Done. `pnpm run check` runs size, boundaries, build, and tests. | `.github/workflows/ci.yml` |
| Supply-chain install policy | Done. pnpm waits a week for a release, refuses trust downgrades and dependency build scripts, and installs only from the lockfile. Actions are pinned by commit. | `test/supply-chain.test.ts` in `ci.yml` |
| Short AGENTS.md as a map | Done. `AGENTS.md` names what an agent cannot infer. | Review |
| Feature map with a check per feature | Done. 33 rows on 2026-12-03. Each new feature adds one. | `feature-map.md`. Review |
| Decisions recorded in the repo | Started. The modular split holds a record. | `docs/decisions/` |
| Pin behavior before a refactor | Done for this split. The test count held at 130 passed before and after. | `pnpm test` |
| Explicit contracts at every boundary | Held. Zod parses requests and vendor bodies. Types live in `domain.ts`. | `pnpm test`. The parsers tests |
| No code comments as a rule with a lint | Done. Existing comments sit in a ratchet baseline that can only shrink; new comments fail unless they are required tool directives. | `scripts/check-comments.mjs` in `pnpm run check`, tested by `test/check-comments.test.ts` |
| Branch-name and PR-body checks | Gap in this repo. The wallet PRs follow the shape by hand. | Planned. The repo hygiene job does not exist yet |
| Guard-paths for Tier A files | Gap. Signing policy, CI, and deploy files hold no automated gate. | Planned. Needs the repo ruleset work |
| Duplicate-code and cycle ratchets | Cycles done: the boundary check fails on any static import cycle in `src/`, and none is allowed. Duplicate code is still a gap. | `scripts/check-boundaries.mjs`. Duplicate code has no enforcer |
| Verification skill and a control CLI | Done. `verify-whale` drives the stdio MCP server, the CLI, and the executor in dry-run, and records evidence for each call (#198). | `.cursor/skills/verify-whale/` and its `scripts/whale-verify.mjs` |
| Signed, owner-authored, trailer-free commits | Gap. This host does not carry the agent signing key. | Planned. The preflight script does not exist in this repo |

## CI, 2026-11-03

This repository runs two workflows. `ci.yml` runs `pnpm run check`, the entrypoint smoke, and the Docker build. `security.yml` runs `pnpm audit`, `cargo audit --deny warnings` over the signer's crates, CodeQL for TypeScript and for the workflows, a Grype scan of the built image that fails on a fixable high-severity finding and sends findings to code scanning, and Gitleaks over the full history. The `docker` job in `ci.yml` also fails when the image runs a Node major other than `.node-version`. `security.yml` also runs weekly, so a new `pnpm audit` or RustSec advisory fails without a code change, and a newly fixable high-severity image finding fails it too. `.gitleaksignore` lists the test fixture token by fingerprint, so any other token still fails. Dependabot proposes npm, Actions, and Docker updates after the same seven-day cooldown that pnpm enforces. Minor and patch updates for npm and Actions arrive in one grouped pull request per ecosystem. Dependabot version updates never propose a major update of an npm package or of the Node image, so a person must start each of those upgrades. A security update can still propose a major when no fixed release exists in the current major, because Dependabot applies `update-types` ignores only to version updates. `dependabot-auto-merge.yml` enables squash auto-merge on a Dependabot pull request whose highest update is minor or patch and whose changed files are only `package.json`, `pnpm-lock.yaml`, the `Dockerfile`, or workflow files, so GitHub merges it once `verify / verify` passes. It leaves a major update, a digest-only Docker update, and any change under `signer/` for a person, because signer changes wait for review. Dependabot alerts and security updates are repository settings, separate from this file, and they were turned on on 2026-11-05. Security updates skip the cooldown, but pnpm still rejects a release younger than seven days, so an urgent fix needs a reviewed change to `pnpm-workspace.yaml` and `test/supply-chain.test.ts`. Branch protection and required checks are repository settings, so they are not in this tree.

## Order

The next gap to close is the duplicate-code check. The repo-level gaps wait on the repo hygiene work. They do not block wallet features, because the wallet workflow already runs its own checks.

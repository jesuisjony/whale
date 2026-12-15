# Release Please recovery for #351

The [failed run](https://github.com/jesuisjony/whale/actions/runs/49587035264) was denied permission to create a PR. The [workflow](../.github/workflows/release-please.yml) already requests pull request, content and issue writes. Adding more YAML permissions cannot override the Actions policy. [#357](https://github.com/jesuisjony/whale/pull/357) was opened manually. [#359](https://github.com/jesuisjony/whale/pull/359) corrected manifest synchronization. The [release rerun](https://github.com/jesuisjony/whale/actions/runs/49590770696) confirms publication of v0.2.0 only.

## Administrator review

Check organization policy and repository Settings → Actions → General → Workflow permissions. The connected integration received HTTP 403 reading this setting. A maintainer must assess the scope of allowing Actions to create and approve pull requests. Keep the default token read-only outside explicitly scoped jobs. Do not enable automated approval. If repository-wide permission is unacceptable, review a dedicated GitHub App installed only on Whale with the minimum release permissions and short-lived tokens. A separate review is needed before wiring any new identity.

## Acceptance

1. On the next eligible main change, check for an existing release branch and PR before dispatching the main workflow. A dispatch can publish a merged release. Never rerun merely to test permissions against an already merged release.
2. Record the run, PR author, base, head SHA and generated version. Require a newly proposed PR from the approved identity. A no-op, branch push or update to a manually created PR is insufficient.
3. Verify the manifest, packages, host plugins, site version and changelog agree. Inspect checks on the generated head. GitHub can suppress downstream workflow events for the default token. If checks are missing or awaiting approval, leave the PR blocked and resolve the event or identity policy with a maintainer.
4. Require normal CI including the required verify / verify check. Never add an alternate passing status, bypass branch rules or approve the bot's own changes. Record the successful evidence on #351 before closure.

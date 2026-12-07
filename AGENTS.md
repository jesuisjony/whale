# AGENTS.md

## Commands

- Check everything: `./scripts/verify.sh`. CI runs the same script.

## Gotchas

- Whale has no caps by default: an unset cap is unlimited in the app, in whale-signer, and in the Turnkey policy. A user sets limits by asking their agent, which calls the MCP `caps` tool or `node dist/src/cli.js caps set --chain <chain> --per-tx <usd> --daily <usd>`, `caps show`, and `caps clear [--chain <chain>] [--all]`. Keep the layers agreeing when you add a cap.

## Decisions not in the repo

- Open PRs ready, not as drafts, and enable auto-merge (`gh pr merge --auto --squash`).
- Never weaken, skip or delete a test to make CI pass. If a test blocks you, stop and report it.
- If `main` is red, fix it first.
- Merge the base into a head branch instead of rebasing, except when restacking a child after its parent merges.
- No code comments.
- Everything committed is in English.
- Agent commits end with an AI co-author trailer.
- A review finding names file:line and a concrete failure scenario. Without a scenario, leave it out.
- Formal verification stays declined unless Jhonny asks for it.
- Changes to `signer/` or the signing policy wait for Jhonny.

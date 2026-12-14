<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/whale-logo-light.svg">
    <img alt="Whale" src="assets/brand/whale-logo.svg" width="280">
  </picture>
</p>

# Whale

Whale is a multichain wallet for AI agents. Strategies such as lee, fomo, and ichiro decide what to trade and call Whale to sign and execute transactions. Agents can check balances, get quotes, swap tokens, bridge between chains, transfer funds, and trade Hyperliquid perpetuals.

**Dry run is the default.** For example, a swap returns the route Whale would take or explains why it skipped the trade. It signs and broadcasts nothing.

## How Whale works

The public gateway serves the [dashboard](https://app.mywhalewallet.com) and the [hosted MCP endpoint](https://app.mywhalewallet.com/mcp). Postgres stores accounts, wallets, and policies. The gateway calls a private executor that checks trades, simulates transactions, and requests signatures.

Locally, you can run commands from the CLI or connect an agent to the Model Context Protocol (MCP) server over standard input and output. For live local sends, Whale asks `whale-signer` to check its own policy and sign. Broadcasting is a separate step.

## Run locally

Use Node.js 22.12 or later and the pnpm version pinned in `package.json`. From the repository root, install dependencies, build Whale, and try a read-only command.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run start:cli portfolio
```

Without a configured wallet, `portfolio` returns `skipped` and explains what to configure.

To start the local MCP server, use this command in your agent's configuration.

```sh
pnpm run start:mcp
```

## Verify changes

Install PostgreSQL server tools and Rust with Cargo, rustfmt, and Clippy. Run the same checks as CI from the repository root.

```sh
./scripts/verify.sh
```

The script starts a temporary Postgres instance, checks and builds the app, runs tests and smoke checks, and verifies the Rust signer.

## Further reading

- [Command and configuration reference](docs/reference.md)
- [Connect an agent](docs/agent-integrations.md)
- [Hosted control plane architecture](docs/adr/0003-hosted-control-plane.md)
- [Deploy Whale](docs/deploy.md) and [operate it](docs/runbook.md)

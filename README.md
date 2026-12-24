<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/whale-logo-light.svg">
    <img alt="Whale" src="assets/brand/whale-logo.svg" width="280">
  </picture>
</p>

# Whale

Whale is a multichain wallet for AI agents. Strategies such as lee, fomo, and ichiro decide what to trade and call Whale to sign and execute transactions. Agents can check balances, get quotes, swap tokens, bridge between chains, transfer funds, and trade Hyperliquid perpetuals.

**Dry run is the default.** For example, a swap returns the route Whale would take or explains why it skipped the trade. It signs and broadcasts nothing.

## Run locally

Whale runs on the computer that hosts your agent. For the first check you need Git, Node.js 22.12 or later and pnpm or Corepack. You can start without a Whale account, separate executor, database, private key or deposit.

```sh
git clone https://github.com/jesuisjony/whale.git && cd whale
node scripts/setup-local.mjs
```

The launcher installs pinned dependencies and builds the server. Setup starts a temporary local server, lists its tools and calls `wallet_status` with no signer or hosted credentials. It prints a JSON configuration to standard output without editing your agent settings.

From the Whale folder, choose one command in a POSIX shell.

**Codex**

```sh
codex mcp add whale -- node "$PWD/scripts/mcp-server.mjs"
```

**Claude Code**

```sh
claude mcp add --scope user whale -- node "$PWD/scripts/mcp-server.mjs"
```

For Cursor, merge the generated entry into `~/.cursor/mcp.json`. See [other local clients](docs/agent-integrations.md). Keep the checkout in place. If you already have a server named Whale, review its configuration before making changes.

Restart the client and ask it to call `wallet_status`. On a fresh install expect `source: "local"`, `broadcastConfigured: false` and `signerConnected: false`. This checks the connection. It does not verify live execution. Your client environment controls the actual session. Provider credentials and RPC access depend on the tools you use.

For a CLI check, run `pnpm run start:cli portfolio` after setup. Without a wallet it returns `skipped` with configuration guidance.

## Optional hosted beta

The public gateway serves the [dashboard](https://app.mywhalewallet.com) and the [hosted MCP endpoint](https://app.mywhalewallet.com/mcp). Postgres stores accounts, wallets, and policies. The gateway calls a private executor that checks trades, simulates transactions, and requests signatures.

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

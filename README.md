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

Choose your client and run one command from the checkout.

```sh
git clone https://github.com/jesuisjony/whale.git && cd whale
node scripts/setup-local.mjs --client codex
```

Choose `codex`, `claude`, `cursor`, `muse` or `gemini` after `--client`. Except for Cursor, install your agent’s CLI first. For Hermes, Grok Bot, Dot and Claude Duet, see [agent setup paths](docs/agent-integrations.md#other-agents). Cursor uses `~/.cursor/mcp.json`. The installer checks the local MCP server before adding Whale to your user settings. Running it again leaves a matching entry alone. It stops if a different Whale entry exists.

For [other clients or manual setup](docs/agent-integrations.md), run `node scripts/setup-local.mjs` without flags. It checks the connection and prints JSON without changing client settings. Keep the checkout in place.

Run `node scripts/setup-local.mjs --demo` from the checkout to preview a transfer and test temporary limits without a wallet. For owner setup and backup checks, follow the [local runbook](docs/runbook.md#local-wallet-setup).

Restart the client and ask it to call `wallet_status`. On a fresh install expect `source: "local"`, `broadcastConfigured: false` and `signerConnected: false`. This checks the connection. It does not verify live execution. Your client environment controls the actual session. Provider credentials and RPC access depend on the tools you use.

For a CLI check, run `pnpm run start:cli portfolio` after setup. Without a wallet it returns `skipped` with configuration guidance.

## Optional hosted beta

The public gateway serves the [dashboard](https://app.mywhalewallet.com) and the [hosted MCP endpoint](https://app.mywhalewallet.com/mcp). Postgres stores accounts, wallets, and policies. The gateway calls a private executor that checks trades, simulates transactions, and requests signatures.

### Plan funding before you deposit

Whale can bridge USDC or USDT between EVM chains on supported LI.FI and Across routes. The destination receives the same token without gas. Relay provides quotes only.

Fund gas separately on the source chain before you bridge and on each destination before you swap. Check that each chain is enabled and allowed by your policy.

| Hosted EVM chain | Native gas token |
| --- | --- |
| Arbitrum, Base, Ethereum, Linea, Optimism, Robinhood Chain, Scroll | ETH |
| BNB Smart Chain | BNB |
| HyperEVM | HYPE |
| Monad | MON |
| Polygon | POL |

Whale cannot execute bridges in either direction between EVM chains and Solana. Fund Solana separately with the tokens you want to trade and SOL for fees.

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

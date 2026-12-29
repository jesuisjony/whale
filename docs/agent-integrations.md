# Whale on agent hosts

Start on the agent’s computer with [local setup](../README.md#run-locally). The five plugins below share the same MCP server and skills. For remote clients, see the [hosted gateway](#hosted-gateway).

## Connect from a local checkout

| Client | Command | Where registration is saved |
| --- | --- | --- |
| Codex | `node scripts/setup-local.mjs --client codex` | Codex CLI user settings |
| Claude Code | `node scripts/setup-local.mjs --client claude` | Claude Code CLI user settings |
| Muse | `node scripts/setup-local.mjs --client muse` | Muse CLI user settings |
| Gemini CLI | `node scripts/setup-local.mjs --client gemini` | Gemini CLI user settings |
| Cursor | `node scripts/setup-local.mjs --client cursor` | `~/.cursor/mcp.json` |

Restart the app after registering. If a Whale entry already points elsewhere, review it in the app before removing or changing it. A project setting can override a user setting. After moving the checkout or updating Node, check the saved paths. Cursor settings must be a regular JSON file. Use manual setup for comments, symbolic links or other formats.

## Other agents

- [Hermes](#hermes-nous-research) installs Whale as a local plugin. Review the scan before enabling it.
- [Grok Bot](https://docs.grok.com/grok-bot/mcp) runs stdio commands on its cloud computer. A local entry is available to every Bot on the account. Run the manual check on that computer and use the generated command and arguments there. Keep keys off the shared computer. For a hosted connection, use [the Grok Bot guide](https://mywhalewallet.com/#setup-grok).
- [Dot](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot) uses ChatGPT plugins. Follow [hosted setup](https://mywhalewallet.com/#setup-dot) and check which plugins are available in Dot.
- [Claude Duet](https://claude.com/product/claude-duet) shares plugins with Claude. Check for Whale after configuring the Claude connector. Direct use in Duet has not been verified. For a local process use Claude Code.

## Manual configuration

Run `node scripts/setup-local.mjs` in the checkout to check MCP and print the local stdio entry. If a client cannot find Node, use the absolute executable path in that entry. Run setup again after moving the folder or changing Node installations. Keep your existing server entries.

The check leaves your client configuration alone. A normal client inherits its own environment. Leave `WHALE_GATEWAY_URL` and `WHALE_API_KEY` unset for local use. The default loopback address without executor credentials reports local settings directly. A custom executor URL or executor credentials select HTTP status instead. Verify the source before acting on a result. Limits with a null value are unset.

| Host | Manifest | Agent definition |
| --- | --- | --- |
| Grok | `.grok-plugin/plugin.json` | Host-managed. Skills under `skills/` |
| Claude | `.claude-plugin/plugin.json` | `.claude/agents/whale-wallet.md` in this repo. Copy kept at `agents/claude/whale-wallet.md` |
| Codex (OpenAI) | `.codex-plugin/plugin.json` | `.codex/agents/whale-wallet.toml` in this repo. Copy kept at `agents/codex/whale-wallet.toml` |
| Muse (Meta) | `.muse-plugin/plugin.json` | `agents/muse/whale-wallet.md` as the Agent Definition source. Muse plugins carry skills and MCP servers. They carry no agents capability, so the definition registers outside the manifest |
| Hermes (Nous Research) | `plugin.json` and `mcp.json` at the repo root, in the Agent Plugins v1 format | Host-managed. Skills under `skills/` |

## Shared setup

Every host manifest starts `node scripts/mcp-server.mjs` over stdio. That launcher has no dependencies, so it runs from a fresh clone. Before it starts the server, it checks two things. `node_modules` must match `pnpm-lock.yaml`. `dist/.mcp-stamp.json` must hold the hash of the current sources, lockfile, and config, and the hash of what `dist/src` holds now. When either check fails, it builds. It runs `pnpm install --frozen-lockfile` if `node_modules` is missing or stale, then `tsc --noEmitOnError`, and then writes a new stamp. A build that fails emits nothing and writes no stamp, so the launcher never starts code that failed to compile. A build you run yourself, such as `pnpm run build` or `pnpm test` on another branch, changes `dist/src` without updating the stamp, so the next start rebuilds. It finds `pnpm` on `PATH` or through Corepack. The first start takes about 10 seconds with a warm pnpm store and longer on a cold one. The build runs in its own process group under a lock in `dist/`. If a host stops the launcher before the build ends, the build still finishes and writes its stamp, and the next start lists the tools. Starts that overlap wait for the same build. Later starts take about 0.1 seconds. `pnpm run check:install` starts the server from a clean archive of `HEAD` through each host manifest and fails when any of them lists no tools.

In a checkout, start the executor with `pnpm run start:executor`, the CLI with `pnpm run start:cli`, and MCP with `pnpm run start:mcp`.

See the [tool inventory](https://mywhalewallet.com/docs/#tools) for the local and hosted tool lists. An agent calls `ready` before a live swap, transfer, or bridge to learn what blocks it and the next action for each blocker. It signs and sends nothing. An agent calls `find_token` to get a token's address from its symbol. Only Whale's built-in tokens have `verified: true`, so the agent asks the user to choose when a match has `verified: false` or the result is `ambiguous`. An agent calls `verify_tx` after a live send to verify on-chain status and balance changes. Set `EXECUTOR_URL` and `EXECUTOR_AUTH_TOKEN` so `wallet_status` can read `GET /status`. Leave `WHALE_BROADCAST` unset. If `LISTING_TRADER_LIVE` is set, boot throws. If `WITHDRAW_ENABLED` is set, boot throws. `POST /withdraw` is absent.

## Claude

Install this directory as a Claude plugin, or copy `agents/claude/whale-wallet.md` into a project's `.claude/agents/`. The plugin reads the root `skills/` directory. Its manifest declares the `whale` server as `${CLAUDE_PLUGIN_ROOT}/scripts/mcp-server.mjs`, because Claude Code starts plugin servers in the project directory, not the plugin root. That entry replaces the `whale` entry in the root `.mcp.json`. The subagent definition restricts itself to shell and read tools. All money movement still goes through the MCP tools and the executor gates.

## Muse (Meta)

Install this directory as a Muse plugin. The manifest at `.muse-plugin/plugin.json` declares the `whale-wallet` skill and the `whale` MCP server, which Muse starts as `node scripts/mcp-server.mjs` from the plugin root. Register `agents/muse/whale-wallet.md` as an Agent Definition when a dedicated wallet agent is wanted. A test keeps its rules in step with the Claude and Codex definitions.

## Codex

Install this directory as a Codex plugin, or copy `agents/codex/whale-wallet.toml` into `.codex/agents/` at the project or user level. The plugin manifest points Codex at `./skills/` and `./.mcp.json`. The agent definition carries the same operating rules as the Claude definition. Keep both files in step when the rules change.

## Hermes (Nous Research)

Hermes installs this repo as a portable Agent Plugins v1 package. It reads the root `plugin.json`, the root `mcp.json`, and the `skills/` directory. See [Portable Agent Plugins v1 packages](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/developer-guide/plugins/index.md#portable-agent-plugins-v1-packages) in the Hermes developer guide.

Use a Hermes release from GitHub, installed with the Hermes installer. v0.23.4 is the release this was checked on. The `hermes-agent` 0.19.0 package on PyPI does not read Agent Plugins v1, so it does not install Whale.

1. Install the package with `hermes plugins install jesuisjony/whale --no-enable`. Hermes scans the package before it installs it, and the scan passes, so you do not need `--force`. The [CI scan](../scripts/hermes-scan.py) runs the Hermes v0.23.4 scanner and requires a safe verdict.
2. Enable it with `hermes plugins enable whale`.
3. Start `hermes` and type `/tools`. Look for `mcp__whale__wallet_status` in the `mcp-whale` toolset.

Hermes starts the `whale` server as `node scripts/mcp-server.mjs` from the package root. The first start builds the package, and a start after `hermes plugins update` rebuilds it. See [Shared setup](#shared-setup). A stdio server gets only the variables that its entry lists, plus a safe baseline. `mcp.json` forwards these variables from your shell or profile `.env`:

- `EXECUTOR_URL`, `EXECUTOR_AUTH_TOKEN`, `WHALE_GATEWAY_URL`, and `WHALE_API_KEY`.
- Each chain's RPC variable and its list form, such as `SOLANA_RPC_URL` and `RPC_URL_8453` or `RPC_URLS_8453`. `balance` needs the RPC variable of the chain it reads. `portfolio` reads every enabled chain, so a chain whose RPC variable is unset comes back failed with that reason while the others still return.
- `HYPERLIQUID_API_URL` and `HYPERLIQUID_ACCOUNT_ADDRESS`. `perp_positions` reads that account, and `perp` reads positions from it while trading on the account whale-signer's keystore key signs for. When it is unset, both fall back to whale-signer's EVM address. The file does not forward `WHALE_SIGNER_KEYSTORE`, so that fallback and `perp` work only from your own server entry, described below. With the keystore set there, set the address only when the keystore key is an approved agent of another master account. `perp` checks that approval, a dry run included, and refuses with `hyperliquid agent is not approved` otherwise. See [Hyperliquid perps](reference.md#hyperliquid-perps).
- The quote provider keys `ZEROX_API_KEY`, `JUPITER_API_KEY`, `LIFI_API_KEY`, `ONEINCH_API_KEY`, and `OKX_API_KEY`. `quote` needs at least one.

Each entry is written as `${NAME}`, so the file holds no value, and Hermes drops a variable that is unset. A test fails when the server reads one of these variables and `mcp.json` does not forward it. The retired `AUTH_TOKEN` is not forwarded. Use `EXECUTOR_AUTH_TOKEN`.

Any other setting needs its own entry, such as `ENABLED_CHAINS`, `WHALE_SIGNER_KEYSTORE`, or optional `HYPERCORE_SELL_LIMITS` to cap live `perp` sell sizes per asset. Define the server in `~/.hermes/config.yaml` under `mcp_servers.whale`. That entry replaces the package's server, so list every variable the server needs:

```yaml
mcp_servers:
  whale:
    command: "node"
    args: ["${HOME}/.hermes/plugins/whale/scripts/mcp-server.mjs"]
    env:
      EXECUTOR_URL: "http://127.0.0.1:8788"
      EXECUTOR_AUTH_TOKEN: "<executor token>"
      ENABLED_CHAINS: "<chain keys>"
```

To use the hosted gateway without a checkout, add a remote entry to `~/.hermes/config.yaml` instead. Run `hermes mcp login whale` in a new terminal and sign in. Restart Hermes or run `/reload mcp`, then check `/tools`.

```yaml
mcp_servers:
  whale:
    url: "https://app.mywhalewallet.com/mcp"
    auth: oauth
```

To use an agent API key instead of OAuth, replace `auth: oauth` with `headers: { Authorization: "Bearer whale_..." }`. The Hermes reference for both forms is [MCP](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp).

## Security

No host integration adds a money path. Every host reaches the same executor. `swap`, `perp`, and `transfer` stay dry-run in the MCP server. A `swap` or `perp` in `mode: "paper"` returns a simulated fill, writes nothing, and signs and sends nothing, even with `WHALE_BROADCAST` on. A live executor still requires `WHALE_BROADCAST` set to `true`, plus Turnkey, screening, simulation, the spend reservation, and the signing policy. No integration asks for a seed phrase or a key.

## Hosted gateway

A hosted Whale exposes one MCP endpoint, `https://<gateway>/mcp`. A client that supports MCP OAuth needs only the URL: on first use it opens the consent page, the user signs in with Google, picks a wallet and the agent's limits, and the client gets its own tokens. A client without OAuth uses an agent API key from the dashboard (`Authorization: Bearer whale_...`).

| Client | Configuration |
| --- | --- |
| Claude Code | `claude mcp add --transport http whale https://<gateway>/mcp`. Add `--header "Authorization: Bearer whale_..."` to use a key instead of OAuth. |
| [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/) | Run `gemini mcp add --transport http whale https://app.mywhalewallet.com/mcp`. Open Gemini CLI in the same project, run `/mcp auth whale` to sign in and check `/mcp list`. |
| [Dot](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot) | In [ChatGPT Plugins](https://chatgpt.com/plugins), choose **+ → Add custom MCP server**. Name it Whale, enter `https://app.mywhalewallet.com/mcp` under **Connection** and select OAuth. Review the warning, select **Create as a plugin** and check the tools. On mobile, open your dot’s profile and select **Customize → Plugins → Whale**. Review permissions before connecting. If Whale is missing, check [workspace access](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt-beta) with your admin. |
| Cursor | `~/.cursor/mcp.json`: `{ "mcpServers": { "whale": { "url": "https://<gateway>/mcp" } } }`, plus `"headers"` for a key |
| Hermes | `~/.hermes/config.yaml`: `mcp_servers: { whale: { url: "https://<gateway>/mcp", auth: oauth } }`, or `headers` for a key. See [Hermes](#hermes-nous-research) |
| VS Code | `.vscode/mcp.json`: `{ "servers": { "whale": { "type": "http", "url": "https://<gateway>/mcp" } } }` |
| OpenAI Agents SDK | `MCPServerStreamableHttp(params={"url": "https://<gateway>/mcp", "headers": {"Authorization": "Bearer whale_..."}})` |
| VPS, SSH, no browser | `WHALE_GATEWAY_URL=https://<gateway> node dist/src/cli.js login`. It prints a code and `https://<gateway>/device`. Approve it there from any signed-in phone or computer. The tokens go to `~/.config/whale/credentials` (or `$XDG_CONFIG_HOME/whale/credentials`, or `WHALE_CREDENTIALS`) with mode 0600 and are never printed. The stdio forwarder reads that file. Run `node dist/src/cli.js whoami` to inspect the stored sign-in, and `node dist/src/cli.js logout` to revoke it at the gateway and delete the file |
| Stdio-only clients | Run `node scripts/mcp-server.mjs` with `WHALE_GATEWAY_URL` set. The local server then forwards every message to the gateway instead of using local tools. With `WHALE_API_KEY` set it sends that agent key. Without one it signs in with OAuth. See [Stdio forwarder sign-in](#stdio-forwarder-sign-in) |
| A bot written in TypeScript | `createHostedClient({ gatewayUrl, apiKey })` from this package: `walletStatus`, `depositAddress`, `balance`, `quote`, `swap`, `transfer`, `bridge`, or `call(tool, args)`. It has no dependencies |

Hosted bots can call these tools after authentication.

- `verify_tx` takes `chainKey` and `tx`. The gateway supplies the agent's address and rejects any other address.
- `portfolio` takes no arguments. It reads native balances, SPL tokens, and ERC-20 contracts in Whale's quote registry or the policy token list. Check `total.excluded` for failed reads and missing prices. Other ERC-20 contracts require explicit listing.
- `perp_positions` takes no arguments and requires `hyperevm` access. It reads Hyperliquid for the assigned EVM address and returns `skipped` if that address is missing.
- `binance_perp` requires the action in both policies. It accepts the local Binance Futures fields and defaults to `dry_run`. Public market data and paper simulations need no credentials. For private reads, set `BINANCE_FUTURES_WALLET_ID` on the executor to bind its Binance Futures credentials to one account. Other callers receive `skipped`. Hosted live orders are disabled.

Every path reaches the same [hosted MCP tools](https://mywhalewallet.com/docs/#tools) under the same agent limits, wallet policy, approvals, and audit trail. The dashboard Agents page lists each agent with its recorded sign-in method (`OAuth`, `Device code`, or `API key` with its short key prefix, never the secret) via `signInMethod` on `GET /api/wallets/:id/agents`. `set_limits` only lowers or keeps the agent's `maxTxUsd` and `dailyUsd` caps. On the dashboard, choose **Edit limits** beside a connected agent to change its networks, actions, or caps within the wallet policy. Restrictions apply immediately. Expanding access takes effect once you approve the change with your passkey. A wider wallet policy also takes effect immediately after you approve it with your passkey.

### Hosted sends

Omit `mode` to preview a swap, transfer, or bridge. Check `wallet_status.supportedModes` before requesting `mode: "live"`. Live requests can move funds. Each request still needs an eligible chain, a permitted route, a spend reservation, and any required passkey approval. After approval, repeat the same command with the same idempotency key. Changing the mode changes the command. If the outcome is uncertain, keep the key and reconcile the original request before sending again.

The executor checks the active enclave, its Turnkey organization, and the source address against its configured signer. The gateway checks the current delegation. The executor must have access to the gateway's PostgreSQL reservation and policy tables. Hosted live mode stays off when broadcast is disabled, the kill switch is on, or Base, Optimism, Blast, or Scroll is enabled. Existing Turnkey grants can refuse transfers, approvals, and bridge calls.

Run `./scripts/verify-hosted-routes.sh` for offline Jupiter and Kyber previews and disabled-chain checks. A successful preview does not authorize signing.

### Stdio forwarder sign-in

With `WHALE_GATEWAY_URL` set and `WHALE_API_KEY` unset, the forwarder uses the sign-in in the credentials file that `whale login` writes. `src/stdio-oauth.ts` holds the logic.

- The sign-in is the gateway's device-code grant (RFC 8628) for the `whale-cli` client. The gateway refuses `whale-cli` at `/oauth/authorize`, so the forwarder uses no loopback redirect and no PKCE. PKCE S256 stays the rule for browser clients that use the authorization code.
- With no stored sign-in, the first tool call starts a device login and fails with the address and the user code, so the agent can show them to you. The same lines go to stderr. Approve the code on `https://<gateway>/device`, and the next call goes through. The device code never leaves the process.
- The forwarder refreshes the access token a minute before it expires, and again once after a 401. Each refresh returns a new refresh token, which replaces the old one in the file. The file is written to a new 0600 file and renamed over the old one.
- The gateway revokes the whole sign-in when a refresh token is used twice. Forwarders that share one file therefore take an exclusive `credentials.lock` beside it before they refresh, and a forwarder that waited reuses the token that the other one stored.
- When the gateway refuses the refresh token, the forwarder deletes the file and starts a new device login.
- A file signed in to another gateway is refused and never sent. Set `WHALE_CREDENTIALS` to keep one file per gateway.
- `node dist/src/cli.js whoami` and `node dist/src/cli.js logout` read `WHALE_CREDENTIALS` or the same default path and take the same `credentials.lock`. `whoami` prints the gateway URL, wallet, agent name, and access-token expiry (refreshing under the lock if needed) and exits non-zero when no credentials exist. `logout` revokes the sign-in at `/oauth/revoke` on a best-effort basis and always deletes the credentials file.
- No access token, refresh token, or device code is written to stdout, stderr, or an error message.

An agent key in `WHALE_API_KEY` always takes precedence over a stored sign-in.

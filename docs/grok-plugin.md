# Use Whale as a Grok plugin

The wallet ships as a Grok plugin named `whale`. The manifest sits in `.grok-plugin/plugin.json`. The MCP entry sits in `.mcp.json`. Skills sit under `skills/`.

## Tools

The `.mcp.json` entry runs `node scripts/mcp-server.mjs` over stdio. The launcher builds the wallet on its first start, so a fresh clone works. The server holds no keys and signs nothing.

| Tool | What it does | Broadcast |
| --- | --- | --- |
| `wallet_status` | Reads local settings or configured executor status | No |
| `quote` | Quotes a swap, or skips when no provider key is set | No |
| `swap` | Dry-run swap through `run` | No |
| `bridge` | Fetches and ranks bridge routes | No |
| `balance` | Reads holdings for one chain and address | No |
| `transfer` | Dry-run transfer | No |

## Install

Run `node scripts/setup-local.mjs` from the Whale checkout on the agent’s computer. It checks the local MCP server and prints a stdio configuration. The default status check works without a separate executor. When using a configured executor, set `EXECUTOR_URL` and `EXECUTOR_AUTH_TOKEN` outside the plugin.

[Grok Bot](https://docs.grok.com/grok-bot/mcp) runs stdio commands on its cloud computer, where all Bots on the account have access. Use paths from that computer. Keep signing credentials off it. The [hosted connector](https://mywhalewallet.com/#setup-grok) is another option.

Leave `WHALE_BROADCAST` unset. If `LISTING_TRADER_LIVE` is set, boot throws. If `WITHDRAW_ENABLED` is set, boot throws. `POST /withdraw` is absent.

## Security

The plugin adds no money path. `swap` and `transfer` stay dry-run inside the MCP server. A live executor still requires `WHALE_BROADCAST` set to `true`, plus Turnkey, screening, simulation, the spend reservation, and the signing policy. The agent never asks for a seed phrase or a key.

# Whale reference

Whale is a multichain wallet for AI agents. Grok, Claude, Hermes, and other hosts can quote, swap, bridge, check a balance, and transfer through one command shape. Strategies such as a listing sniper stay outside the wallet and call in.

Fast swaps and bridges across EVM and Solana are the product. Signing stays on the lowest-latency path that the policy allows. Dry-run is the default. This package does not broadcast a mainnet transaction on its own.

Support the project on Ko-fi: https://ko-fi.com/jesuisjony

## Architecture

The public shape is `WalletCommand` in `src/commands.ts`. An `Asset` names a chain, a chain key, an address, a symbol, and decimals. Amounts at the boundary are smallest-unit strings.

`run(command)` dispatches `WalletCommand`, and the MCP `perp` tool runs on the local signer path (`src/local-perps.ts`). Native BTC commands are in [Native Bitcoin](#native-bitcoin).

| Command | Result |
| --- | --- |
| `quote` | A route quote, or `skipped` when no provider is injected. |
| `swap` | `would_swap` with the best signable route a dry run quotes, or `skipped` with the reason. Nothing is signed or broadcast. With whale-signer, `mode: "live"` and `notionalUsd` run the live path below. `mode: "paper"` returns a simulated fill, as [Paper swaps](#paper-swaps) describes. |
| `bridge` | Routes fetched from LI.FI, Across, and Relay, ranked by fee, and a plan. `broadcast` stays false. On the hosted gateway, `bridge` plans dry-run only under the agent's chains, actions, caps, token list, and destination list, and always returns `broadcast: false`. With whale-signer, the MCP `bridge` tool's `mode: "live"` and the CLI's `bridge --live` run the path in [Live bridges](#live-bridges). |
| `balance` | Holdings for one chain and address. |
| `portfolio` | Holdings on every enabled chain, with a USD estimate per chain and a total. |
| `find_token` | Every token that matches a symbol on one chain. Whale's built-in tokens come first with `verified: true`. Matches from LI.FI's token list or Jupiter's token search follow with `verified: false`. `ambiguous` is true when there is more than one match, and no match is an empty list. It signs and sends nothing. |
| `verify_tx` | On-chain verification of a transaction hash or signature through the configured RPCs (EVM receipt and status, Solana signature status, Bitcoin through Esplora). Returns `confirmed`, `failed`, `pending`, or `not_found`, the block or slot, confirmations, and the wallet's native and token balance changes when derivable. `not_found` is not `failed`. It signs and sends nothing. |
| `perp` | An immediate-or-cancel Hyperliquid perp order sized from `notionalUsd` at the mark price. It needs whale-signer. A dry run returns `would_send` with the planned actions and signs nothing. `mode: "live"` runs the path in [Hyperliquid perps](#hyperliquid-perps). |
| `perp_positions` | The Hyperliquid perp account: margin, withdrawable, each position with entry, mark, liquidation price, PnL, leverage and funding, and the open orders. Each order is a limit or a trigger order (stop, take profit, or trailing stop) with its trigger price and condition. A trailing stop that waits for activation has no trigger price yet. A stop that has fired and still rests is a limit. A position take-profit or stop has size `entire position`. An order of a shape Whale does not know goes in `unreadableOrders` with its id and the reason, and the positions and margin still read. It reads `HYPERLIQUID_ACCOUNT_ADDRESS`, or whale-signer's EVM address, and moves no money. |
| `transfer` | `would_send` in dry-run. With whale-signer, `mode: "live"` runs the live path below. Without it, live is `skipped`. |

Under that boundary the existing engines stay. `src/aggregators/` races quotes. `src/routing.ts` plans hops. `src/executor.ts` is the swap state machine. `src/broadcast/` sends a signed transaction when a caller has already chosen live mode inside the engine. `src/signing-policy.ts` is the last check before a signature. `src/chains.ts` is the chain table.

A swap command builds an internal swap intent and, when an executor is injected, calls that engine. Quote and swap with no injected provider return `skipped` and do not touch the network.

The layout follows the Binah rules at <https://github.com/jesuisjony/binah> (rules v6.1, 2026-12-07). Binah's host blueprint is a React and Hono app, so this tree does not copy that folder layout. It keeps the rules that fit a Node wallet. One product directory, one folder per feature, a typed contract, a short `AGENTS.md`, a `feature-map.md`, a file-size ratchet, import boundaries, and one check command.

## How an agent calls Whale

MCP. `pnpm run start:mcp` speaks stdio. The tools are `wallet_status`, `quote`, `swap`, `bridge`, `balance`, `perp`, `perp_positions`, `transfer`, `bitcoin_wallet`, `portfolio`, `find_token`, `send_bitcoin`, `caps`, `ready`, and `verify_tx`. Each tool parses its arguments into a `WalletCommand`, except `wallet_status` (`GET /status`), `perp` (`PerpOrder`), `find_token` (`src/find-token.ts`), `verify_tx` (`src/verify-tx.ts`), `caps` ([Caps](#caps)), and `ready` ([Readiness](#readiness)). Host manifests live in `.grok-plugin`, `.claude-plugin`, `.codex-plugin`, `.muse-plugin`, and the root `plugin.json` for Hermes. Each starts `scripts/mcp-server.mjs`, which builds a fresh clone on its first start, so an install straight from GitHub lists the tools. The skill is `skills/whale-wallet/SKILL.md`.

CLI. After `pnpm run build`, `node dist/src/cli.js quote` takes `--sell-chain`, `--sell-address`, `--sell-symbol`, `--buy-chain`, `--buy-address`, `--buy-symbol`, `--sell-amount`, and `--slippage-bps`. `swap`, `bridge`, `balance`, `portfolio`, `find-token`, `verify-tx`, `perp-positions`, `transfer`, `caps`, and `ready` are the other commands. `portfolio` takes no flags and prints what the MCP `portfolio` tool returns. `find-token --chain <chain> --symbol <symbol>` prints what the MCP `find_token` tool returns. `verify-tx --chain <chain> --tx <hash-or-signature> [--address <address>]` prints what the MCP `verify_tx` tool returns. `swap --paper` runs a [paper swap](#paper-swaps). `bridge` takes `--from-chain`, `--to-chain`, `--asset` (USDC or USDT), `--amount` in the smallest unit, and `--to`. `bridge --live --idempotency-key <key>` signs it through whale-signer, as [Live bridges](#live-bridges) describes. `login` signs a machine with no browser in to a hosted gateway by device code, `whoami` prints the gateway URL, wallet, agent name, and access-token expiry for the stored sign-in, and `logout` revokes that sign-in at the gateway and deletes the credentials file. See [Hosted gateway](agent-integrations.md#hosted-gateway).

HTTP. `pnpm run start:executor` serves `/health`, `/status`, `/execute`, `/rebalance`, and `/withdraw`. `/execute` with the executor token forces dry-run. A strategy bearer can ask the engine to run under that strategy's cap. This service does not accept listing alerts.

## Not in this tree

Listing match, watchlist refresh, and the receive-then-buy flow stay in Rocket. Rocket calls Whale later through a dry-run client. See <https://github.com/jesuisjony/rocket>.

## Check

```bash
pnpm install --frozen-lockfile
pnpm run check
```

`pnpm run check` runs the file-size ratchet, the import boundaries, the duplicate-code ratchet, the no-comments ratchet, the TypeScript build, the unit tests, and the web build. It needs Node 22.12 or later. Corepack picks the pnpm version pinned in `package.json`. Tests use fakes. They do not acquire market data and they do not broadcast. Set `TEST_DATABASE_URL` to a Postgres you can drop schemas in to run the database tests too. CI does. Each run uses its own schema.

## Still open

Live bridging. `executeBridge` in `src/bridge/execute.ts` signs LI.FI (through its AcrossV4 facet) and Across routes between EVM chains: screening on both chains, the bridge reservation on the spend journal, a simulation of the approval and bridge together, and a signing-policy rule that binds the destination chain, the recipient, the refund address, and the exact charge. The same rule bounds what arrives. The output token must be the same USDC, USDT, or WETH on the destination chain, from the table in `src/signing-policy/bridge-tokens.ts`. The minimum output must be within `MAX_BRIDGE_FEE_BPS` of the charge, and no exclusive relayer may be named. The destination must be an enabled chain. LI.FI's swap-then-bridge call, which LI.FI quotes today with a fee step, signs only when every swap step passes the LI.FI step table. Whale removes the few-second exclusivity window Across adds to its own quotes before it signs, so any relayer may fill. With `WHALE_BROADCAST` unset it stops at a signed, unsent transaction. The local MCP `bridge` tool in `mode: "live"` and the CLI's `bridge --live` call it, as [Live bridges](#live-bridges) describes. Hosted live sends stay behind gate #80. A dry-run `bridge` still fetches and ranks routes without signing. Relay stays quote-only, because its deposit names no destination chain or recipient. deBridge is not called, because its fixed fee is charged in the native coin outside the quote and this path has no native price.

Host manifests do not forward `WHALE_SIGNER_KEYSTORE` or the cap and allowlist variables a local live send reads. Set them in the environment that starts `mcp-server.js`.

## Local live sends with whale-signer

Set `WHALE_SIGNER_KEYSTORE` to a whale-signer keystore and the stdio MCP server listens on the loopback interface (`WHALE_SIGNER_PORT`) for `whale-signer serve`. The token is the `.token` file beside the keystore, the one `serve` reads. A live `swap` or `transfer` then runs these steps in order:
1. Whale builds the transaction. A swap goes through the executor in live mode: screening, liquidity, the per-trade and daily USD caps, the firm quote, and the minimum output. A transfer must pay an `OWNER_WITHDRAW_ADDRESSES` entry inside the same USD caps.
2. Whale simulates it and applies its app signing policy.
3. Whale hands the job to whale-signer. Its refusal is a tool error that names the job and the signer's reasons. Whale verifies every signature against the keystore's address.
4. With `WHALE_BROADCAST` unset, the result is `signed` with the job id and hash. The signed bytes are not returned and nothing is sent.

The CLI runs the same steps through the same code as the MCP tools:

```sh
node dist/src/cli.js swap --live --notional-usd <usd> --idempotency-key <key> <the dry-run swap flags>
node dist/src/cli.js transfer --live --idempotency-key <key> --asset-chain <chain> --asset-address <token> --asset-symbol <symbol> --asset-decimals <n> --to <owner address> --amount <smallest unit>
```

It listens on `WHALE_SIGNER_PORT` for `whale-signer serve` until the send ends. It refuses to start while the MCP server holds that port, and returns `skipped` with what to set while `WHALE_SIGNER_KEYSTORE` is unset. Without `--live`, `swap` and `transfer` stay dry runs.

The daily USD total for local sends is kept in `<keystore name>.spend.json` beside `WHALE_SIGNER_KEYSTORE`, so a restarted MCP server counts what was already spent today. With `WHALE_BROADCAST` and `DATABASE_URL` set, it is kept in Postgres instead. Whale refuses every live local send while that file is not a Whale spend file. whale-signer's own ledger is a second limit, and it also survives a restart.

### Local spot outcomes

Local swaps, transfers and approvals keep `status`, `broadcast`, `jobs` and `txs`. A send with a transaction record also returns `outcome` with `chainKey`, `tx` and `state`. A skip before signing has no transaction ID or outcome. Neither `status: "sent"` nor `broadcast: true` proves execution.

| `outcome.state` | Meaning |
|---|---|
| `held` | Whale signed but did not broadcast. Broadcast is off by default. |
| `submitted` | Whale submitted the transaction and has no final receipt yet. |
| `delayed` | Verification is unresolved or the route stopped at an intermediate asset. |
| `reverted` | The transaction failed on chain. |
| `confirmed` | The chain confirmed success. Only this state includes `outcome.delta`. |

Save `outcome.chainKey` and `outcome.tx` (hash or signature). After a restart, pass those fields to MCP `verify_tx` or run `node dist/src/cli.js verify-tx --chain <chainKey> --tx <tx>`. Pass `address` (CLI `--address`) with the original sender address if the configured account changed. Verification only reads the chain. A held signature has no submission to reconcile.

If a transfer may have reached the network but the RPC failed, the local sender still throws. Its error carries a `delayed` outcome when the transaction ID is known. CLI stderr and MCP error text contain JSON with `error` and `outcome` in this case.

Verification keeps its existing fields and adds the same `outcome` object. Both `pending` and `not_found` map to `delayed`. Check again before retrying a send. A lookup covers one transaction. For replacements or multi-leg swaps, check the relevant IDs in `txs` and verify the intended output asset before recording a fill.

`outcome.delta` contains `nativeChange` and `tokenChanges` from verification. Each change has a signed `delta` string in smallest units. A null native change or empty token list can mean the RPC lacked details. Never substitute a quote for a missing change. Strategies own reconciliation and fill records.

## Caps

The local app has no spend caps by default. An unset cap is unlimited, so with no caps a live send signs whatever the other checks allow. A cap you set refuses anything over it, with the same refusal text as before. `WHALE_BROADCAST` stays off by default and dry run stays the default mode, so nothing is broadcast until you turn that on.

Ask your agent to set limits. It calls the MCP tool `caps`, or runs the CLI:

```sh
node dist/src/cli.js caps set --chain <chain> --per-tx <usd> --daily <usd>
node dist/src/cli.js caps set --per-tx <usd> --daily <usd> --bridge-per-tx <usd> --bridge-daily <usd> --bridge-fee-bps <bps> --perp-leverage <x>
node dist/src/cli.js caps show
node dist/src/cli.js caps clear --chain <chain>
node dist/src/cli.js caps clear --all
```

`set` also takes `--withdraw-per-tx <usd>`, `--withdraw-daily <usd>`, `--slippage-max-bps <bps>`, `--bitcoin-fee-sats <sats>`, `--bitcoin-fee-rate <sat/vB>`, and `--bitcoin-inputs <n>`. With `--chain`, `set` takes only `--per-tx` and `--daily`, and those apply to that chain on top of any cap for every chain. `clear` with no flag removes the caps for every chain and keeps the per-chain ones. Each value must be a positive finite number, and a bps or leverage value a whole number in its range. `show` prints every cap with its value or `unlimited` and its source.

Caps are saved in `$XDG_CONFIG_HOME/whale/caps.json`, or `~/.config/whale/caps.json`, or the file `WHALE_CAPS_FILE` names. The file is written to a fresh 0600 file and renamed into place. A file that does not parse refuses to load, so a broken file never reads as unlimited. The CLI, the MCP server, the local signer path, and the executor read it at start, and the MCP server reads it again before each live send, so a change applies to the next send without a restart. The environment variables below still set caps. When both set the same cap, the stricter one wins, and `caps clear` cannot lift a cap the environment sets.

The app enforces USD caps. A trade at the per-transaction cap is allowed if it also fits the remaining daily budget. Pending reservations and committed spend both count. Concurrent requests compete for the same budget. The local spend file and PostgreSQL preserve reservations across restarts. Clearing a chain cap leaves the other chains and the spend history intact.

The Rust signer and Turnkey enforce separate backstops. Whale does not convert a USD cap into a fixed token or wei limit. Setting or clearing a USD cap leaves those policies alone. HyperCore signing allows headroom for slippage while the app still checks the requested USD amount.

An omitted Rust spend limit is unlimited. Turnkey omits the native value condition unless you set `MAX_NATIVE_VALUE_WEI` or supply `maxValueWei` in the deployment manifest. An explicit zero forbids native value. If both sources are present they must agree. Review existing Turnkey policies before switching to an uncapped configuration. Generating a policy does not update an installed policy.

Whale checks planned EVM native amounts against the configured backstop before reserving spend and checks refreshed quotes before sending the first leg. The app cannot read a separate Rust process’s private policy or predict the actual proceeds of a swap. Independent signer checks still apply, including fees, allowed destinations and transaction decoding.

The hosted gateway creates a separate wallet policy with initial transaction and daily limits. The owner edits those limits on the dashboard. Local `caps` commands do not change them. A hosted agent can lower its own per-transaction (`maxTxUsd`) and daily (`dailyUsd`) caps through the hosted MCP tool `set_limits`. On the dashboard, choose **Edit limits** beside a connected agent to change its networks, actions, or caps within the wallet policy. Restrictions apply immediately. Expanding access takes effect once you approve the change with your passkey. A wider wallet policy also takes effect immediately after you approve it with your passkey.

## Readiness

Before a live swap, transfer, or bridge, an agent can ask Whale whether the send can run now and what is missing if not. The MCP tool is `ready`. The CLI takes the same request:

```sh
node dist/src/cli.js ready --operation transfer --chain <chain> --asset-address <token> --asset-symbol <symbol> --asset-decimals <n> --amount <smallest unit> --to <owner address>
```

`--operation` is `swap`, `transfer`, or `bridge`. For a swap, the asset is the one sold. A transfer needs `--to`. A bridge moves USDC or USDT and needs `--to` and `--to-chain`. Optional `--router` names the EVM spender to check or approve, `--quoted-at-ms` checks quote freshness against `QUOTE_TTL_MS`, `--buy-address`, `--buy-symbol`, `--buy-decimals`, and `--slippage-bps` support refreshing a stale swap quote, and `--fix` resolves policy-allowed blockers and re-checks readiness. The MCP tool names the fields `operation`, `chainKey`, `asset` with `address`, `symbol`, and `decimals`, `amount`, `to`, `toChainKey`, `router`, `quotedAtMs`, `buyAsset`, `slippageBps`, and `fix`.

The answer holds `ready`, a list of `blockers`, and when `fix` is true a list of `fixes`. Each blocker has a `type`, a `severity`, the facts behind it, and one `nextAction`. `ready` is false while any blocker has severity `blocking`.

| Type | Severity | Reported when |
| --- | --- | --- |
| `no_signer` | blocking | `WHALE_SIGNER_KEYSTORE` is unset. Whale knows no wallet address, so it skips the balance, gas, and allowance checks |
| `signer_unreachable` | blocking | The keystore, its token file, or the whale-signer settings cannot be read. The reason is a fixed text with no path and no file content |
| `insufficient_funds` | blocking | The wallet holds less of the asset than the amount |
| `insufficient_gas` | blocking | The native balance left after the send would be under the chain's native reserve, the same floor a live native transfer keeps |
| `cap_exceeded` | blocking | The amount in USD is over a set cap, counting today's spend from the whale-signer spend file for a daily cap. It names the cap, the chain of a per-chain cap, the limit, and the layer that set it: `env`, `whale caps`, or `env and whale caps` |
| `destination_not_allowed` | blocking | `to` is not in `OWNER_WITHDRAW_ADDRESSES` |
| `chain_disabled` | blocking | The chain is disabled, its support tier is not `live`, or no RPC is configured for it |
| `allowance_missing` | blocking | No known spender may pull the ERC-20 amount. For a swap the spenders are the chain's allowlisted routers (or `router` when set). For a bridge they are the LI.FI and Across contracts, and the check runs only while `ALLOW_HOT_APPROVAL` is off unless `router` is set |
| `stale_quote` | blocking | `quotedAtMs` is at least `QUOTE_TTL_MS` old for a swap or bridge |
| `broadcast_off` | info | `WHALE_BROADCAST` is off. A dry run and signing still work, and only a real send is off |
| `price_unavailable` | blocking | Whale has no USD price for the asset, so it cannot check the caps |

With `fix` false (the default), `ready` reads the config, the caps with their source as `caps show` prints them, whale-signer's public addresses, balances, the USD price, allowances, and `OWNER_WITHDRAW_ADDRESSES`, and signs nothing, sends nothing, starts no whale-signer queue, and moves no money. With `fix` true (`ready --fix`), Whale resolves only policy-allowed blockers and re-checks readiness: it signs one exact-amount ERC-20 approval through the signing policy and whale-signer when `ALLOW_HOT_APPROVAL` is on and the spender is allowlisted (held signed when `WHALE_BROADCAST` is off), and refreshes a `stale_quote`. Funds, gas, signer, disabled chain, cap, and destination blockers are never auto-fixed; caps and allowlists are never edited. It reports a wallet address, never a token, a keystore path, or keystore content. A failed RPC read is a tool error, not a blocker. With broadcasting enabled and `DATABASE_URL` set, the day's spend lives in Postgres, and `ready` counts no earlier spend toward a daily cap.

## Paper swaps

A paper swap shows what a swap would fill at now. The MCP `swap` tool takes `mode: "paper"` with the dry-run arguments. The CLI takes `swap --paper` with the dry-run flags. Whale quotes the best signable route as a dry run does, takes `slippageBps` off the quoted output, and returns `status: "paper_fill"` with a `fill`:

| Field | Value |
| --- | --- |
| `chainKey` | The chain of the swap. |
| `sell` | The sold token's address, symbol, and `sellAmount`. |
| `buy` | The bought token's address and symbol, `quotedAmount` from the quote, and `amount`, which is `quotedAmount` less `slippageBps`. |
| `route` | The quote's hops. |
| `quoteSource` | The aggregator that quoted the route. |
| `slippageBps` | The slippage taken off the quoted output. |

The fill depends only on the command and the quote. Whale writes nothing, keeps no balance, and checks no caps, so the same command and quote return the same fill. It skips where a dry run skips, such as a disabled chain or slippage over `MAX_SLIPPAGE_BPS`. It makes no signing call, no RPC write, and no broadcast, even with broadcasting enabled, and it needs no whale-signer. A strategy that paper trades keeps its own fills, balances, and PnL.

## Live bridges

With whale-signer set up as in [Local live sends with whale-signer](#local-live-sends-with-whale-signer), the MCP `bridge` tool takes `mode: "live"` and an `idempotencyKey`. The CLI takes the same order as `bridge --live --idempotency-key <key>` with the dry-run flags. It listens on `WHALE_SIGNER_PORT` for `whale-signer serve` until the bridge ends, so it cannot run while the MCP server holds that port. Without `--live` the CLI plans the bridge without signing. A live bridge can move USDC or USDT from whale-signer's EVM address to an `OWNER_WITHDRAW_ADDRESSES` entry on another enabled EVM chain. Whale runs these steps in order:
1. Whale refuses a chain whose support tier is not `live`.
2. Whale refuses an amount above `MAX_USD_PER_TRADE` or `MAX_BRIDGE_USD`, when set, before it fetches a quote.
3. Whale takes the cheapest LI.FI or Across quote whose fee is within `MAX_BRIDGE_FEE_BPS`, when set. Relay stays quote-only.
4. `executeBridge` screens both tokens, reserves the spend on the daily caps, simulates the approval and the bridge, and applies the app signing policy. whale-signer then signs or refuses. A refusal is a tool error, and on the CLI it exits 1 with the job and the reasons.
5. With `WHALE_BROADCAST` unset, the result is `signed` with the transaction hashes, and nothing is sent.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MAX_BRIDGE_USD` | unset | The most one bridge may move, in USD. Unset is unlimited |
| `DAILY_BRIDGE_USD_CAP` | unset | The most all live bridges may total in one spend day, in USD. Bridges also count against `DAILY_USD_CAP`. Unset is unlimited |
| `MAX_BRIDGE_FEE_BPS` | unset | The most a bridge may keep, in bps of the amount sent. Unset is unlimited, so the app signing policy checks no fee floor. whale-signer checks no fee floor while its own `evm.maxBridgeFeeBps` is unset |

## Hyperliquid perps

The `perp` tool trades a perp on the account that whale-signer's keystore key signs for. Whale reads positions from the account that `HYPERLIQUID_ACCOUNT_ADDRESS` names, or from the key's EVM address when it is unset. When that address is another account, a dry run included, Whale checks `extraAgents` first and refuses with `hyperliquid agent is not approved` unless the key is an approved agent of it. The key's own address needs no such check. Before each order Whale reads the position in the coin:
- With no position, Whale sends an isolated `updateLeverage` before the order, so neither a long nor a short opens at Hyperliquid's cross default.
- With a position open, the order runs at the position's own margin mode and leverage, cross included. A buy grows a long, or reduces or flips a short. A sell reduces or flips a long, or grows a short. The order is not reduce-only, so a sell larger than the long closes it and opens a short with the rest.
- When the position cannot be read, the order is skipped with `hyperliquid position unreadable`.

Whale checks the Hyperliquid order minimum even on dry runs. If `MAX_USD_PER_TRADE` falls below that minimum, every order fails. Rounding down to the lot size can also bring an order below the minimum at the mark price or the slippage-adjusted limit price.

In `mode: "live"`, Whale checks whichever of `MAX_USD_PER_TRADE`, `DAILY_USD_CAP` and `MAX_PERP_LEVERAGE` are set, and an unset one is unlimited. It then checks its signing policy and asks whale-signer; with `WHALE_BROADCAST` unset the result is `signed` and nothing is sent. The `perp` tool takes no leverage. A signal sent to the executor can set `leverage` on a buy, subject to `MAX_PERP_LEVERAGE` when configured, capped by the coin's `maxLeverage` in Hyperliquid's `meta`. It applies when the account has no position, or on an open isolated long. On an open cross long it is refused, and on an open short it is ignored. A signal that sets `leverage` on a sell is refused. [docs/threat-model.md](threat-model.md) has the full rules.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HYPERLIQUID_ACCOUNT_ADDRESS` | unset | The account Whale reads positions from. Orders are signed by the keystore key and trade on the account that key signs for. Locally, set it only when the keystore key is an approved agent of another master account: Whale checks that approval before it reads the position, a dry run included, and refuses with `hyperliquid agent is not approved` otherwise. Without it, Whale reads the agent's own account. On the executor (`executor-server.ts`) there is no keystore fallback: without it, every perp order is skipped as `hyperliquid position unreadable`, a sell included, and live boot with `TURNKEY_HYPERLIQUID_ADDRESS` set refuses to start |
| `HYPERCORE_SELL_LIMITS` | empty | A JSON object of sell limits, keyed `hypercore:perp:<asset>:sold` (or `hypercore:spot:<asset>:sold` for a spot sell) in integer base units. A live sell, a close included, is refused when it is above its key's limit. A key with no limit is unlimited. whale-signer keeps its own limit for the same key in its policy file |
| `MAX_USD_PER_TRADE` | unset | The most one send may be worth, in USD. Unset is unlimited |
| `DAILY_USD_CAP` | unset | The most all live sends may total in one spend day, in USD. Unset is unlimited |
| `MAX_PERP_LEVERAGE` | unset | The highest isolated leverage the app's signing policy signs. Unset is unlimited, though Hyperliquid still caps each coin at its own `maxLeverage` |

A dry run plans the order and checks none of the signing limits, so a dry-run sell returns `would_send` with `HYPERCORE_SELL_LIMITS` unset.

`SUPPORT_TIERS` can mark HyperCore for dry runs only. A dry run then still plans HyperCore for a HyperCore token, while live refuses HyperCore and trades a liquid alternate on another chain when the token has one, or skips the trade when it has none. With that tier, a dry run does not predict the live venue. ZKsync defaults to dry runs and behaves the same way.

## Post-quantum signing

Whale signs Solana with ed25519, EVM chains and HyperCore with secp256k1, and Bitcoin with P2WPKH. `WHALE_PQ_SCHEME` reserves PQ schemes for each family. A reserved scheme refuses to sign in its family until its upstream spec ships, and it never falls back to the classical scheme. `wallet_status` reports `pqReadiness` with each chain's upstream status and tracking issue. [docs/post-quantum.md](post-quantum.md) has the full table and what Whale will do next.

## Native Bitcoin

Whale holds, receives, and sends native BTC from the whale-signer key. The address is P2WPKH (the BIP84 format) for the same secp256k1 key as the EVM address. BTC is not a swap, quote, or bridge asset.

Set `BITCOIN_NETWORK` to enable Bitcoin. The keystore must carry `bitcoinPublicKey`. Run `whale-signer upgrade` on a keystore made before Bitcoin support. Whale accepts the key only when it hashes to the keystore's `evmAddress`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BITCOIN_NETWORK` | unset | The one network Whale uses. Unset turns Bitcoin off |
| `BITCOIN_ESPLORA_URL` | Network-dependent | The Esplora indexer. Live mainnet pins mempool.space. Regtest requires an explicit URL |
| `BITCOIN_WITHDRAW_ADDRESSES` | empty | Comma-separated destinations. Each must decode for `BITCOIN_NETWORK`, or the config fails to load |
| `BITCOIN_MAX_FEE_SATS` | unset | The highest fee in sats one send may pay. Unset is unlimited |
| `BITCOIN_MAX_FEE_RATE` | unset | A fee market above this rate in sat/vB refuses the send. Whale never lowers the rate to fit. Unset is unlimited |
| `BITCOIN_MAX_INPUTS` | unset | The most coins one send may spend |

The signer also enforces its own Bitcoin policy. Missing `maxFeeSats` or `maxInputs` entries impose no signer limit.

`portfolio` includes the Bitcoin wallet's confirmed sats. `bitcoin_wallet` reads the address, the confirmed and pending sats, and the USD value. `balance` with `chainKey` `bitcoin` reads any address on the network. `send_bitcoin` takes `idempotencyKey`, `to`, `sats`, and `mode`:

1. Whale refuses a destination outside `BITCOIN_WITHDRAW_ADDRESSES` and a fee rate above the cap.
2. It spends confirmed coins only, largest first, one send at a time. Change below the dust threshold goes to the fee.
3. Its app policy checks the exact unsigned bytes and every previous transaction. It reads each amount from a previous transaction that hashes to its outpoint.
4. It prices the spend (inputs minus change) in USD against `MAX_USD_PER_TRADE` and reserves it on the same daily cap as every other local send.
5. whale-signer checks its own `bitcoin` policy section and signs. Whale verifies each signature against the BIP143 digest before it accepts the answer.
6. With `WHALE_BROADCAST` unset, the result is `signed` with the txid and `signedTransaction`, and nothing is sent. The spend stays charged to the daily cap, because anyone holding the signed transaction can still send it.
7. With broadcasting enabled, Whale posts the signed transaction to the indexer's `POST /txs/test` for `testmempoolaccept` and broadcasts only when it is allowed. From that post on the indexer holds the signed transaction, so the spend stays charged as in step 6. Only an `allowed: false` answer for the same txid releases the reservation. An indexer error, a wrong txid, a body that is not JSON, and any failed broadcast keep it.
8. If the journal commit fails after the transaction is recorded, the result says the spend journal did not commit. The row stays reserved with the txid. Reconciliation reads that txid from the indexer: a confirmed transaction commits the row, and one that is still unconfirmed or not visible yet stays reserved, so it keeps counting against the daily cap.

The simulation needs an indexer that answers `POST /txs/test`, as mempool.space does on every network it serves. Blockstream's Esplora does not, so a live send through it stops before broadcast and its spend stays charged to the daily cap. `node scripts/bitcoin-regtest-proof.mjs` proves the held transaction passes `testmempoolaccept` on a regtest node and that whale-signer refuses a destination outside its policy. Set `BITCOIN_CLI` to a `bitcoin-cli` wrapper, or `BITCOIN_RPC_URL`, `BITCOIN_RPC_USER`, and `BITCOIN_RPC_PASSWORD`. `BITCOIN_RPC_WALLET` names the funded wallet. Build the signer first with `cargo build --release --locked` in `signer/`.

---
name: whale-wallet
description: Call the Whale wallet. Quote, dry-run swap, rank a bridge, read a balance, read or trade Hyperliquid perps, or dry-run a transfer. Use when an agent needs to move or inspect value across EVM, Solana, and Hyperliquid.
---

# Whale wallet

Whale is a multichain wallet. The MCP tools are `wallet_status`, `quote`, `swap`, `bridge`, `balance`, `perp`, `perp_positions`, `transfer`, `bitcoin_wallet`, `send_bitcoin`, and `caps`. Prefer the MCP tools. The CLI is `node dist/src/cli.js` (`quote`, `swap`, `bridge`, `balance`, `perp-positions`, `transfer`, and `caps`).

## Rules

- Call `wallet_status` before a command that can move value. Say the mode and the caps.
- Whale has no caps by default. An unset cap is unlimited. When the user asks for limits, call `caps` with `action: "set"`, for example `{ "action": "set", "chain": "<chain>", "perTx": <usd>, "daily": <usd> }`, or run `node dist/src/cli.js caps set --chain <chain> --per-tx <usd> --daily <usd>`. Without `chain`, set also takes `bridgePerTx`, `bridgeDaily`, `bridgeFeeBps`, `perpLeverage`, `withdrawPerTx`, `withdrawDaily`, `slippageMaxBps`, `bitcoinFeeSats`, `bitcoinFeeRate`, and `bitcoinInputs`. `action: "show"` (`caps show`) lists each cap, `unlimited` when unset. `action: "clear"` (`caps clear [--chain <chain>] [--all]`) removes saved caps. Set or clear caps only when the user asks, and tell them what changed. A cap in the environment cannot be cleared this way.
- `swap` is dry-run. It broadcasts nothing.
- `bridge` fetches routes from LI.FI, Across, and Relay and ranks them by fee. The destination must be an owner address on an enabled chain. The plan sets `broadcast` to false. With whale-signer, `mode: "live"` and an `idempotencyKey` sign the cheapest LI.FI or Across route. Whale checks `MAX_USD_PER_TRADE`, `DAILY_USD_CAP`, `MAX_BRIDGE_USD`, `DAILY_BRIDGE_USD_CAP`, and `MAX_BRIDGE_FEE_BPS` when set, and an unset one is unlimited. With `WHALE_BROADCAST` off, the result is `signed` and nothing is sent. The CLI takes the same order as `bridge --live --idempotency-key <key>`.
- `transfer` dry-run returns `would_send` and broadcasts nothing. Live transfer is skipped. Local signing is not wired for live sends.
- Amounts are smallest-unit strings.
- `perp_positions` reads the Hyperliquid perp account and moves nothing. Its numbers are Hyperliquid's decimal strings, not smallest units. A short has side `short`. Funding paid is positive. An open order has `kind` `limit` or `trigger`. A trigger order fires at `triggerPx` when `triggerCondition` holds. With `isPositionTpsl` true it closes the whole position, and its size is `entire position`. A trailing stop that waits for activation has `triggerPx` null. A stop that has fired and still rests is a `limit`. An order Whale cannot read is in `unreadableOrders`, so do not treat `openOrders` as complete while that list is not empty.
- `perp` places an immediate-or-cancel Hyperliquid perp order sized from `notionalUsd` (in USD, not smallest units) and needs whale-signer. It trades on the account whale-signer's key signs for, and reads the position in `coin` from `HYPERLIQUID_ACCOUNT_ADDRESS` or whale-signer's EVM address, skipping when unreadable. When that address is another account, a dry run included, it refuses unless the key is an approved agent of it. With no position it sets 1x isolated leverage first. With a position open, the order runs at that position's margin mode and leverage, cross included. The order is not reduce-only, so a sell larger than the long closes it and opens a short with the rest. It takes no leverage argument. Hyperliquid refuses an order under 10 USD, so Whale refuses a `notionalUsd` under 10, and refuses every perp order while `MAX_USD_PER_TRADE` is under 10. `MAX_USD_PER_TRADE` and `DAILY_USD_CAP` have no default, and an unset one is unlimited. It also refuses an order whose size, rounded down to the coin's lot size, is worth under 10 USD at the mark or at its slippage-capped limit. As guidance, not a guarantee, leave room above the 10 USD venue minimum, and more for a coin with a coarse lot size such as BTC. A dry run does not check `HYPERCORE_SELL_LIMITS`, and a live sell is refused unless `HYPERCORE_SELL_LIMITS` sets `hypercore:perp:<asset>:sold`.
- Never ask for a seed phrase, a private key, a passphrase, or a Turnkey secret. Never print one.
- A quote is not a fill. Wait for a landed transaction hash before saying value moved.

## Out of scope

Listing alerts, watchlists, and snipers are not wallet commands. They call Whale. They do not live in this package.

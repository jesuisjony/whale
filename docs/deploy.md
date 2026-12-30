# Deploy Whale on Railway

Deploy one executor from this repository. Leave `WHALE_BROADCAST` unset until you have read [Threat model](threat-model.md) and loaded a Turnkey key on purpose.

## Build

The Railway root is the repository root. The Dockerfile pins `node:22-bookworm-slim` by digest, enables corepack for the pnpm version and hash in `package.json`, and runs `pnpm install --frozen-lockfile`. The runtime stage adds `--prod`. The Dockerfile command is `node dist/src/executor-server.js`. That is the same file `pnpm run start:executor` runs. `railway.json` checks `GET /health`. Do not add a public domain. Boot throws if `RAILWAY_PUBLIC_DOMAIN` is present. Call the executor on the private network URL.

`pnpm run start:cli` and `pnpm run start:mcp` run on a laptop. The container command stays `node dist/src/executor-server.js`. The MCP tools are `wallet_status`, `quote`, `swap`, `bridge`, `balance`, `perp`, `perp_cancel`, `perp_positions`, `binance_perp`, `transfer`, `bitcoin_wallet`, `portfolio`, `find_token`, `send_bitcoin`, `caps`, `ready`, and `verify_tx`.

jayson's `uuid` is overridden to `11.1.1` and its `stream-json` to `3.7.0` in `pnpm-workspace.yaml`. jayson still imports the old `StreamValues` path, so `patches/jayson@4.3.0.patch` points that require at the 3.7 stream adapters. pnpm applies the patch during install and fails the install if it no longer applies. The image does not install `@solana/web3.js` 3.

Railway injects `PORT`.

## Data

Attach Postgres when you later enable live mode. Use the private network URL. The executor writes the spend journal only in live mode. When `DATABASE_URL` is set, the executor must acquire a Postgres advisory lock before serving requests.

During a rollout, the replacement logs once while it waits for the previous executor to drain. It retries every second and exits if the lock stays busy for 25 seconds. Set `EXECUTOR_LOCK_RETRY_MS` and `EXECUTOR_LOCK_TIMEOUT_MS` to positive whole milliseconds to change the interval and wait limit. Leave time for startup before the health check deadline. The previous executor must receive `SIGTERM` or `SIGINT` before the replacement can become healthy.

## Secrets

Keep these out of the repo. Set them as Railway variables. The executor needs `EXECUTOR_AUTH_TOKEN` of 16 characters or more. Boot refuses the old shared `AUTH_TOKEN` name.

Set these Turnkey variables on the executor.

- `TURNKEY_API_PUBLIC_KEY`, `TURNKEY_API_PRIVATE_KEY`
- `TURNKEY_ORGANIZATION_ID` for the legacy single signer. Hosted signing requires `HOSTED_SERVICE_TOKEN` and reads the organization from `wallets.turnkey_sub_org_id`.
- `TURNKEY_EVM_ADDRESS`, `TURNKEY_SOLANA_ADDRESS`, `TURNKEY_HYPERLIQUID_ADDRESS`
- `HYPERLIQUID_ACCOUNT_ADDRESS`, the Hyperliquid master account that `TURNKEY_HYPERLIQUID_ADDRESS` is an approved agent of. Without it, every perp signal is skipped as `hyperliquid position unreadable`, a sell included, and live mode with `TURNKEY_HYPERLIQUID_ADDRESS` set refuses to boot
- `HYPERCORE_SELL_LIMITS`, optional per-asset sell limits from [Hyperliquid perps](reference.md#hyperliquid-perps). Unset keys are unlimited
- `ROUTER_ALLOWLIST_JSON` as a map of chain id to router addresses (Monad 143 defaults to the 0x AllowanceHolder and the KyberSwap router from `DEFAULT_ROUTERS` when the map does not name it), and `APPROVAL_CACHE_JSON` after the router approval in the [runbook](runbook.md)

Live mode refuses `KEYSTORE_PATH` and `KEYSTORE_PASSPHRASE`.

Set a provider key only for a quote source you want.

- `ZEROX_API_KEY`, `JUPITER_API_KEY`, `LIFI_API_KEY`, `LIFI_INTEGRATOR`
- `ONEINCH_API_KEY` (1inch Business KYC or KYB is the vendor's requirement)
- `OKX_API_KEY`, `OKX_API_SECRET`, `OKX_API_PASSPHRASE`
- `KYBERSWAP_CLIENT_ID`, `VELORA_PARTNER`
- `ACROSS_API_KEY`, `ACROSS_INTEGRATOR_ID`, `RELAY_API_KEY`, `DEBRIDGE_ACCESS_TOKEN`
- `GOPLUS_API_KEY`, `BLOCKAID_API_KEY` only if `TOKEN_SCREENING=true`
- `COINGECKO_API_KEY` on the executor. The public API takes one contract per price call, so the executor makes one call per token holding and chain every `PRICE_REFRESH_MS`
- `BINANCE_FUTURES_API_KEY`, `BINANCE_FUTURES_API_SECRET` on the executor for signed Binance USDT-M Futures reads and live `binance_perp` actions (optional `BINANCE_FUTURES_API_URL`, default `https://fapi.binance.com`)

Live swaps require `ZEROX_API_KEY`, `ZEROX_SETTLER_ALLOWLIST_JSON` (see the [runbook](runbook.md)), and a `KYBERSWAP_CLIENT_ID` of your own. Also set `RPC_URL_<chainId>` and `SOLANA_RPC_URL`. Add fallbacks with `RPC_URLS_<chainId>` and `SOLANA_RPC_URLS`. In live mode every RPC URL must be `https` or a `railway.internal` host. Ethereum is off by default. To trade on it, add `ethereum` to `ENABLED_CHAINS`, and set `MEV_RPC_URL_1=https://rpc.flashbots.net` if you want private Ethereum delivery. In live mode `NOTIFIER_WEBHOOK_URL` must be `https` or a `railway.internal` host. `WALLET_HOLDINGS_JSON` names the mints. Live mode reads the amounts from chain and skips the trade when that read fails. `NOTIFIER_WEBHOOK_URL` receives the public report and nothing else.

Default boot leaves `WHALE_BROADCAST` unset. `GET /health` returns `{"ok":true}`. `GET /status` shows `live` false. If `LISTING_TRADER_LIVE` is set, boot throws. If `WITHDRAW_ENABLED` is set, boot throws. `POST /withdraw` is absent.

## Live mode

Set `WHALE_BROADCAST` to the exact string `true` only after Turnkey and `DATABASE_URL` are present. The process exits on boot if either is missing, if a service token is short or reused, or if a public domain variable is set. `KILL_SWITCH=true` stops new buys without deleting the key. Run one executor replica. `railway.json` sets `numReplicas: 1` and a 20 second draining window. Turnkey setup is in the [runbook](runbook.md). Revocation is in the [threat model](threat-model.md).

# Whale website and dashboard design

Open `whale.pen` in Pencil and select **Whale**. Start at **User journeys** above the landing page. The screens follow [the site](../site/) and [the dashboard](../web/src/) at `ab1280f`. The PNG exports predate this review.

| File | What it shows |
| --- | --- |
| `whale.pen` | Current screens, editable journey map, original components and earlier concepts |
| `screens/` | Lossless WebP fills for the current frames. Keep this directory beside the Pencil file. |
| `exports/landing-desktop.png` | The 9 landing sections stacked, desktop |
| `exports/landing-mobile.png` | The 9 landing sections stacked, mobile |
| `exports/docs-desktop.png` | Docs: chapter 1 Install, chapter 2 Comparison |
| `exports/auth-browser.png` | Auth: connect chooser, sign-in, consent, connected, device code, agents, passkey approval, Grok connector |
| `exports/auth-terminal.png` | Auth: `whale init`, `whale login` (device code), Claude Code OAuth, `whale status` |
| `exports/auth-mobile.png` | Auth: device code entry and passkey approval on a phone |
| `logos/` | Chain and host logos that the `.pen` file loads as image fills |

## Canvas layout

The **Whale** page pairs 1440 px desktop views with 390 px mobile views. Follow each column down. The landing and docs sections join edge to edge. The mobile comparison table scrolls horizontally, so additional frames show the middle and right side.

| Desktop x | Frames |
| ---: | --- |
| 0 | Landing navigation, hero, profiles, networks, install, host picker and test, comparison, contribute, footer. Examples show large swaps and external sends. |
| 2400 | Docs navigation, Install, Comparison, Networks, Tools, Safety model and footer. Contributing links out. |
| 4800 | Host setup for ChatGPT, Claude, Codex, Claude Code, Grok Bot, Gemini, Hermes and Dot. |
| 7200 | Sign-in, waiting for a passkey, rejected passkey and Google sign-in errors. |
| 9600 | First wallet, unavailable setup, new and existing passkeys, both limited access prompts, setup in progress, conflict and self-hosted signer pairing. |
| 12000 | Wallet list, account menu, avatars, wallet details, balances, frozen wallets, missing wallets, networks and delegation updates. |
| 14400 | Wallet permissions, immediate tightening, loosening after passkey approval, cancellation of earlier scheduled changes, approval modes, threshold validation and recipients. |
| 16800 | Connected agents, connector instructions, API key creation and rotation, tighter and wider limits, saved limits and revocation. |
| 19200 | OAuth sign-in, wallet selection, setup, deferred setup, permission review, customization and expired requests. |
| 21600 | Device code entry, expiry, review, denial and connection. |
| 24000 | Settings, backup passkey creation and approval, cancellation and webhooks. |
| 26400 | Approvals, activity, copy feedback and dismissed passkey requests. |
| 28800 | Dark theme examples from the site and dashboard. |
| 31200 | Loading, retry, passkey and unfreeze states, agent chain selection, OAuth limits and device permissions. |
| 33600 | Mixed network permissions, passkey setup, failed copy, wallet next steps and Slack webhook format. |

The approval details and signer command have extra line breaks to separate adjacent labels and actions. The screen frames use browser captures with synthetic account data, masked addresses and placeholder credentials. Some states show the affected card at its original viewport width. Browser and operating system passkey dialogs are outside the app. The frames have fixed themes. To refresh a screen, render the matching route or card at the same width, replace its WebP and adjust the frame height in Pencil.

**Components and earlier concepts** preserves the editable components, light and dark variables, whale drawing, original site layouts, notes and authentication studies. The older CLI and authentication concepts include ideas that have not shipped.

## Visual rules

- White background, black text, and 1px lines. No shadows.
- Geist Light display type at 96 to 132px with -0.035em tracking. Geist Mono for code.
- Card corners are 24 to 28px. Buttons and badges are pills.
- Pastel accents (lavender, violet, mint, peach, sky, butter) appear only on icons, dots and highlights.
- Every color is a variable with a light and a dark value. The site turns each into a `light-dark()` token, follows the system theme, and has a theme toggle in the nav.
- The hero is a static line-art pencil sketch of a southern right whale (ballena franca austral) breaching onto its back, drawn from a reference photo. Black lines on white with hatching for tone, no filled areas. The site serves the `WhaleBreachSketch` frame as `site/assets/whale.svg`. The current dark landing page inverts the drawing.
- Two dark details differ from the earlier concepts. Links and the active docs number use lavender, not the pen's violet, because violet on `#0A0A0A` is 2.9:1 and lavender is 8.5:1. The one-color host logos (Codex, Grok, Hermes) are inverted, because the pen's black logos vanish on `#0A0A0A`.

## Install

The [landing page](../site/index.html#install) walks through account creation, connecting an agent and testing the connection. The [docs](../site/docs/index.html#install) show all eight host guides together. The earlier `InstallBlock` component belongs to the archived local setup design.

## Comparison

The table compares agent integrations. Network examples describe transaction support, not every network with a readable balance. The license row identifies the published component, without making claims about hosted infrastructure. Reviewed December 18, 2026.

- Whale uses [Turnkey or a local signer](../web/src/pages/Wallets.tsx), [hosted permissions](../src/gateway/policy.ts), [approval modes](../web/src/profiles.ts), [agent integrations](../docs/agent-integrations.md) and the [MIT license](../LICENSE). Per-request and daily caps refer to hosted defaults. Local limits are optional.
- MetaMask Agent Wallet documents [key management](https://github.com/MetaMask/metamask-docs/blob/main/agent-wallet/reference/architecture.md), [chains](https://github.com/MetaMask/metamask-docs/blob/main/agent-wallet/reference/supported-chains.md), [modes](https://github.com/MetaMask/metamask-docs/blob/main/agent-wallet/reference/trading-modes.md) and [outflow policy](https://github.com/MetaMask/metamask-docs/blob/main/agent-wallet/reference/outflow-policy.md). Guard requests additional approval above the rolling daily limit on server wallets. See the [CLI and MIT skills](https://github.com/MetaMask/agent-skills).
- Phantom documents [MCP signing and the dedicated agent account](https://docs.phantom.com/phantom-mcp-server). The MCP reference does not specify configurable spending caps. The [transfer flow](https://github.com/phantom/phantom-agent-kit/blob/main/skills/phantom-wallet-mcp/SKILL.md#two-step-transaction-flow) defaults to simulation before confirmation and supports an explicit skip. See the [MIT Agent Kit](https://github.com/phantom/phantom-agent-kit).
- PayBox documents [key custody, agent support, server limits and plugin license](https://github.com/moonpay/paybox-plugin), [network families](https://github.com/moonpay/paybox-plugin/blob/main/skills/paybox-pay-and-swap/SKILL.md) and [credential approval modes](https://github.com/moonpay/paybox-plugin/blob/main/skills/paybox-get-started/SKILL.md#approval-modes).

The local and hosted inventories come from the MCP registries in the linked source revision. `test/site-release.test.ts` checks both pages against the checkout and compares the site icons with `assets/brand`.

## Copy claims only what the code backs

Each claim was checked against `origin/main` on 2026-12-11 (`a4849b7`).

| Topic | Site copy | Why |
| --- | --- | --- |
| Verbs | "Quote, swap and transfer, bridge USDC and USDT, trade Hyperliquid and Binance USDT-M perps, paper-trade swaps and perps, and hold and send native BTC (dry-run by default; self-hosted live, hosted pending)" | The local MCP exposes `quote`, `swap` (`dry_run`, `paper`, `live`), `bridge` (`dry_run`, `live`), `balance`, `perp` (`dry_run`, `paper`, `live`), `perp_cancel`, `perp_positions`, `binance_perp` (`dry_run`, `paper`, `live`), `transfer`, `bitcoin_wallet`, `portfolio`, `find_token`, `send_bitcoin`, `caps`, `ready`, and `verify_tx` (`src/mcp-server.ts:39-57`). Both the local MCP `bridge` tool and CLI `bridge --live` (`src/cli.ts:65-80`, `src/cli.ts:123`) execute live LI.FI or Across bridges through `whale-signer` (`src/local-bridge.ts:44-72`), obeying optional `MAX_BRIDGE_USD`, `DAILY_BRIDGE_USD_CAP`, and `MAX_BRIDGE_FEE_BPS` when set; Relay remains quote-only (`src/local-bridge.ts:68`). The hosted gateway exposes `wallet_status`, `deposit_address`, `balance`, `quote`, `swap`, `transfer`, `bridge` (dry-run planning), `network_costs`, `x402_quote`, `pending_requests`, `cancel_request`, and `set_limits` (`src/gateway/mcp-tool-schemas.ts:6-19`). |
| Swap and transfer | Dry-run by default + paper mode, self-hosted live | Local MCP and CLI swaps/transfers default to `dry_run` and sign live through `whale-signer` when requested (`src/mcp-server.ts:42`, `src/cli.ts:41-48`). `swap` also supports stateless `mode: "paper"` / `swap --paper` with no signer, caps, or ledger (`src/mcp-server.ts:42`, `src/cli.ts:42-44`). Hosted sends (`swap`, `transfer`, `bridge`) stay dry-run during beta (`src/gateway/mcp-tools.ts:123`, `src/gateway/mcp-tools.ts:193`). |
| Optional caps & `caps` tool | "Whale has no caps by default. Set per-trade, daily or leverage caps with the caps tool (whale caps set\|show\|clear) or env vars. Hosted set_limits can only lower caps, never raise them." | Since #262, all caps (`MAX_USD_PER_TRADE`, `DAILY_USD_CAP`, `MAX_PERP_LEVERAGE`, bridge caps, sell limits) are optional and unlimited when unset (`src/limits.ts:5-18`, `src/caps-command.ts:63`). Users manage saved caps via the MCP `caps` tool or CLI `whale caps set|show|clear`; the stricter of env and saved caps wins. Hosted `set_limits` can only lower or keep an agent's caps (`src/gateway/mcp-tools.ts:148-161`); widening applies immediately after passkey approval in the dashboard. |
| Networks | "15 networks", with a badge on each limited chain | The public list excludes retired Blast and includes native Bitcoin. Ethereum: opt-in. Monad: opt-in, routers shipped (`src/chains.ts:297`), and its support tier defaults to disabled (`src/support.ts:6`). zkSync: on, with live sends at dry-run by default, because its support tier defaults to `dry_run` (`src/support.ts:6`) and hosted wallets exclude it (`src/chains.ts:310`). Its badge reads "dry-run" where the pen says "opt-in", and its chip is dimmed like Monad's. Base, Optimism and Scroll: live, because they have L1 fee budgets in `DEFAULT_EVM_FEE_LIMITS` (`src/signing-policy/turnkey.ts:84`). Their badge reads "self-hosted live", because hosted sends stay dry-run during beta. The hosted Turnkey policy renders their L2 gas clause (`src/signing-policy/turnkey.ts:84`), so an enclave wallet reaches them after its owner re-runs delegation. Blast is retained for historical lookups only. HyperCore: orders only, because no route calls the withdraw path (`src/broadcast/hypercore.ts`). Bitcoin: hold + send, because `send_bitcoin` sends only to `BITCOIN_WITHDRAW_ADDRESSES` (`src/bitcoin/send.ts:92`) and no tool trades BTC. |
| Approval | "Trades on its own; optional per-trade and daily USD caps" | On `main` since #88, the owner approval threshold defaults to none, and hosted swaps, transfers, and bridges are priced and checked against agent and wallet caps when set. An owner can still set a threshold, and sends above it wait for a passkey approval. |
| Hosted gateway | "Sends are dry-run during beta" | Hosted live is not open; hosted `swap`, `transfer`, and `bridge` plan in dry-run (`src/gateway/mcp-tools.ts:123`, `:193`). |
| Signer | "Self-hosted signer, for EVM, Solana, HyperCore, BTC" | `whale-signer` signs EVM, Solana, HyperCore and Bitcoin jobs (`signer/src/lib.rs`). Local MCP/CLI live swaps, transfers, bridges, Hyperliquid perps, and `send_bitcoin` sign through it. |
| Install | "Copy one block into any agent that can run shell commands" | The block runs `git clone` and `pnpm`, starts the executor on port 8788 with an `EXECUTOR_AUTH_TOKEN`, the port `.mcp.json` points at, then registers the MCP server with the same token, so `wallet_status` can reach it. Hermes installs the package with `hermes plugins install jesuisjony/whale` (#197). |
| License | "MIT License" | The `LICENSE` file landed in #94. |
| Hyperliquid perps | "Hyperliquid perp orders — including reduceOnly, GTC limits, SL/TP triggers (normalTpsl/positionTpsl) and perp_cancel — pass the signing policy before any is sent, with a 10 USD venue minimum and optional MAX_PERP_LEVERAGE." | `perp` supports IOC and resting GTC limits (`tif: "Gtc"` + `limitPx`), `reduceOnly` capped to the opposing open position, attached or standalone reduce-only SL/TP trigger orders (`normalTpsl`/`positionTpsl`), and stateless `mode: "paper"`; `perp_cancel` cancels open orders with zero spend charge (`src/local-perps.ts:41-54`, #306, #309). Both TS (`src/signing-policy/hypercore.ts:54-168`) and Rust (`signer/src/hypercore.rs`) validate every action before signing. `MAX_PERP_LEVERAGE` and USD caps are optional (unlimited when unset, #262). `belowPerpMinimum` refuses orders under Hyperliquid's 10 USD minimum before signing (`src/limits.ts:36`, #211). Approved-agent verification runs when trading for another account (`src/hyperliquid.ts:174`, #195). |
| Binance USDT-M perps | "Binance USDT-M perps run through the separate binance_perp tool." | `binance_perp` (`src/binance-futures/tool.ts:16`, #310) provides read actions (`exchange_info`, `mark_price`, `position_mode`, `position_risk`, `open_orders`, `open_algo_orders`, `user_trades`, `get_order`) and write actions (`set_margin_leverage`, MARKET/LIMIT `order` with optional `reduceOnly`, reduce-only `STOP_MARKET`/`TAKE_PROFIT_MARKET` `algo_order` on `MARK_PRICE`, `cancel`, `cancel_algo`). Default mode is `dry_run`; explicit stateless `mode: "paper"` simulates orders (with venue rounding and `minNotional` checks), algo orders, cancels (`src/binance-futures/tool.ts:11`), and margin/leverage updates without credentials or a ledger; `mode: "live"` requires `WHALE_BROADCAST=true` and `BINANCE_FUTURES_API_KEY`/`BINANCE_FUTURES_API_SECRET` and verifies one-way position mode. |
| Agent utilities | "portfolio, find_token, ready (--fix) and verify_tx" | `portfolio` reads balances across all enabled chains in one call (`src/mcp-server.ts:51`); `find_token` resolves symbols from Whale's verified list first, then LI.FI/Jupiter (`src/find-token.ts:132`); `ready` / `ready --fix` runs preflight checks and optional auto-approvals (`src/readiness.ts:16`, `src/cli.ts:164`); `verify_tx` verifies EVM, Solana, and Bitcoin transactions on-chain (`src/verify-tx.ts:51`). |
| LI.FI swaps (docs only) | "On Ethereum, Optimism, zkSync, Base and Arbitrum, a LI.FI swap signs only when ROUTER_ALLOWLIST_JSON lists the LI.FI diamond, a self-hosted whale-signer's policy file lists it too, and every swap step calls a router in the LI.FI step table" | `scripts/lifi-step-targets.mjs` writes one table for chains 1, 10, 324, 8453 and 42161 to `src/signing-policy/lifi-targets.ts:3` and `signer/src/lifi_targets.rs:3` (#183). `.github/workflows/lifi-step-targets.yml:53` runs `--check` on matching pull requests, on `main` and daily. |
| Outside text | "RPC failures, Hyperliquid rejections and Bitcoin indexer errors reach the agent in Whale's own words" | RPC errors pass through `rpcReason` (`src/rpc-reason.ts:60`, #193). A Hyperliquid rejection in an unknown form becomes a fixed string (`src/hyperliquid.ts:406`, #178). An Esplora refusal keeps only a known bitcoind reason (`src/bitcoin/esplora.ts:83`, #204). |
| Support tiers | "SUPPORT_TIERS refuses a chain name it doesn't know, and local live sends obey each chain's tier" | Unknown keys throw at load (`src/support.ts:20`, #189). Local live sends check the tier (`src/local-sends.ts:77`, #177). |
| Spend counting (docs only) | "A sent BTC spend keeps counting" | A failed journal commit leaves the row reserved with its txid (`src/bitcoin/send.ts:52`, #173, #192). The spend_journal cap has a TLA+ model (`.cursor/skills/spend-cap-model/SpendCap.tla`, #199). |
| Hosted caps (docs only) | "Hosted wallet_status reports remainingTodayUsd, and hosted set_limits can only lower or keep an agent's caps" | `src/gateway/mcp-tools.ts:125` (#149), `src/gateway/mcp-tools.ts:148`. |
| Enclave L2 chains (docs only) | "The hosted Turnkey policy renders their L2 gas clause" | `src/signing-policy/turnkey.ts:84` (#194). Blast still has no L1 budget, so it gets no clause. |
| Checks (docs only) | "./scripts/verify.sh", "verify-whale", and "a test keeps every tracked file clear of the Hermes install scan" | `scripts/verify.sh`, `.cursor/skills/verify-whale/SKILL.md` (#198), `test/host-manifests.test.ts:201` (#200). |
| Add a network | "An entry in src/chains.ts plus its fee limits" | A new EVM chain also needs a `DEFAULT_EVM_FEE_LIMITS` entry, or it gets no Turnkey clause (`src/signing-policy/turnkey.ts:84`). |

## Authentication

The production gateway is `https://app.mywhalewallet.com`, and MCP clients connect to `https://app.mywhalewallet.com/mcp`. Each place an agent runs gets one step and its own revocable credential:

| Where the agent runs | Step | Credential |
| --- | --- | --- |
| This computer only | `npx whale init` | Executor token in a 0600 file, executor bound to loopback. No account. |
| Claude Code, Codex, Cursor, VS Code | Add the MCP URL, sign in once | OAuth 2.1, PKCE S256, loopback redirect, 1-hour access token, rotating refresh token |
| Grok | Add a custom connector with the MCP URL | Same OAuth flow, discovered from `/.well-known/oauth-protected-resource` |
| VPS, SSH, Hermes | `whale login` (`whale logout` / `whale whoami`) | OAuth device authorization grant (RFC 8628) |
| A bot with no human | Create an API key in Agents | `whale_<id>_<secret>`, shown once, stored as a hash, scoped to one wallet and its caps |

Owners sign in with a passkey (Google as the first-time fallback) and approve sends above their threshold with a passkey.

### Already on `main`

- MCP OAuth: protected-resource and authorization-server metadata, dynamic client registration, client ID metadata documents, PKCE S256 only, https or loopback redirects, resource-bound tokens, 1-hour access tokens, 30-day refresh tokens with reuse detection, revocation, and `/oauth/whoami` (`src/gateway/routes-oauth.ts`, `src/gateway/oauth-store.ts`).
- Passkey sign-in (`POST /auth/passkey/options`, `POST /auth/passkey` in `src/gateway/routes-auth.ts`, `web/src/pages/Login.tsx`, `web/src/passkey-signin.ts`) with Google sign-in as the first-time fallback. Passkeys for step-up and approvals (`src/gateway/routes-passkeys.ts`).
- Consent page with wallet and limits, and a list of what the agent can and cannot do under them that updates as the limits change (`web/src/pages/Connect.tsx`, `web/src/scope.ts`). API keys shown once and hashed, with rotate and revoke (`src/gateway/agents.ts`, `web/src/pages/Agents.tsx`).
- A stdio forwarder that uses `WHALE_GATEWAY_URL` and `WHALE_API_KEY` (`src/mcp-server.ts`).
- Device authorization grant (RFC 8628): `/oauth/device_authorization`, the `/device` page, and polling on `/oauth/token` (`src/gateway/routes-device.ts`, `src/gateway/device-store.ts`, `web/src/pages/Device.tsx`). CLI `login`, `logout`, and `whoami` (`node dist/src/cli.js login|logout|whoami`, `src/cli.ts:196-216`, `src/login.ts`, #300) manage credentials under `~/.config/whale/credentials` with mode 0600 and a shared lock.
- Sign-in method recorded on each agent (`sign_in_method` in `migrations/0012_agent_sign_in_method.sql`, #304), returned as `signInMethod` on `GET /api/wallets/:id/agents`, and shown in the Sign-in column of the Agents table (`web/src/pages/Agents.tsx`, `web/src/agent-signin.ts`).

### Designed here, not built yet

- `whale` CLI: `init`, `status`, `doctor --gateway`, `mcp install <host>`. `package.json` has no `bin`, so `login`, `logout`, and `whoami` run as `node dist/src/cli.js <cmd>`.
- The QR code and the requester's city on the device-code screens. The page shows the address the request came from.
- A standalone OAuth success page. OAuth redirects to the client. Device approval shows “Agent connected” in the dashboard.
- The stdio forwarder can't use OAuth or device tokens yet, only an API key.

## Logo sources

- Hosts: `@lobehub/icons-static-svg` 1.71.0 (MIT), converted to PNG.
- Ethereum, BNB Chain, Solana: `cryptocurrency-icons` 0.18.1 (CC0-1.0), converted to PNG.
- Other chains: DefiLlama chain icons (`icons.llamao.fi`).

The logos are trademarks of their owners. Check each brand's usage guidelines before launch.

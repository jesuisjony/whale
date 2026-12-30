# Run Whale on one machine

Use this when you want the CLI, the MCP server, or the executor on a laptop. For Railway, use [Deploy Whale on Railway](deploy.md).

## What default boot does

Leave `WHALE_BROADCAST` unset. The process does not broadcast.

If `LISTING_TRADER_LIVE` is set to any value, boot throws `LISTING_TRADER_LIVE is closed`. If `WITHDRAW_ENABLED` is set to any value, boot throws `WITHDRAW_ENABLED is closed`. `POST /withdraw` is absent.

The scripts are `start:executor`, `start:cli`, and `start:mcp`. The MCP tools are `wallet_status`, `quote`, `swap`, `bridge`, `balance`, `perp`, `perp_positions`, `transfer`, `bitcoin_wallet`, `portfolio`, `find_token`, `send_bitcoin`, `caps`, `ready`, and `verify_tx`.

## Local wallet setup

Run `node scripts/setup-local.mjs --demo` from the checkout. It previews a fictional transfer and checks bridge limits in a temporary folder. This checks Whale in isolation. Restart your agent and ask it to call `wallet_status` to check its own connection. Expect local mode and broadcasting off. An open queue can be idle. Connected means an authenticated poll arrived within the past minute. It does not imply approval.

### Owner only

For a self-hosted wallet use a separate Unix account and a trusted checkout inaccessible to the agent for writes. Follow the [signer guide](../signer/README.md) to prepare a private unlock file and set `WHALE_SIGNER_PASSPHRASE_FILE` to its absolute path. Keep the unlock file separate from the wallet and its backup. Never paste secrets into chat. Run once for a new wallet.

```bash
cargo build --release --locked --manifest-path signer/Cargo.toml
node scripts/local-wallet.mjs init "$HOME/whale-wallet"
```

Store an independent copy of `wallet.keystore.json` on private backup storage. Use owner-only permissions. Replace the example backup path below with its absolute path.

```bash
node scripts/local-wallet.mjs check-backup "$HOME/whale-wallet" /backup/wallet.keystore.json
```

This compares encrypted files and runs the signer's upgrade command on a temporary copy to check unlocking. Share only `public.json` for address discovery. Follow the signer guide for separate service credentials and limits. The demo does not configure signer policy or enable broadcasting. The development command `pnpm run create-wallet` uses a different format. For hosted signing see [Load Turnkey](#load-turnkey).

## Build

```bash
pnpm run build
pnpm --filter @whale/web run build
```

The first command builds the server into `dist/`. The second builds the dashboard into `web/dist`. The gateway refuses to start without `web/dist/index.html`. The executor, the CLI, and the MCP server need only the first command.

## Migrate the hosted schema

`DATABASE_URL=... pnpm run migrate` applies the numbered files in `migrations/` under an advisory lock. A second run prints `migrations: up to date`. It refuses to run when an applied file changed or when the database is ahead of the build. The executor tables still create themselves at boot.

## Dashboard

`web/` is a Vite and React app in the pnpm workspace. `pnpm run check` builds it. `pnpm --filter @whale/web run dev` serves it on `http://localhost:5173` and proxies the server routes to a gateway on port 8080. For local sign-in, start that gateway with `GATEWAY_PUBLIC_URL=http://localhost:5173` and register `http://localhost:5173/auth/google/callback` on the Google client.

The gateway serves `web/dist`:
- Each page goes out with `no-cache` and a CSP that allows only this origin, plus `https://api.turnkey.com` for the delegation step.
- Hashed assets cache for a year.
- Unknown paths under `/api/`, `/auth/`, `/oauth/`, `/mcp`, and `/.well-known/` stay JSON 404s.

The pages are:
- **Sign-in:** a passkey first, then Google. Google creates the account. A passkey works only after it is added in Settings.
- **Wallets:** create an enclave wallet.
- **Wallet:** enclave setup, deposit addresses, the policy editor with passkey approval for widening, agents with one-time keys, freeze and unfreeze.
- **`/connect`:** the OAuth consent page. It names the client first and offers Google only after that.

## Start the gateway

The gateway is the public process from ADR 0003. `pnpm run start:gateway` applies migrations, then listens on `PORT` (default 8080). Docker runs it from the same image with `node dist/src/gateway-server.js`.

| Variable | Rule |
| --- | --- |
| `GATEWAY_PUBLIC_URL` | A bare origin. `https` outside `localhost`. Google redirects to `/auth/google/callback` on it. |
| `DATABASE_URL` | Required. The role needs DDL rights while migrations run at boot. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | A Google OAuth web client. Register the callback URL above as its only redirect URI. |
| `GATEWAY_SECRET` | At least 32 random bytes, base64url. It seals the short-lived login state. Rotating it cancels logins in flight, not sessions. |
| `GATEWAY_TRUST_PROXY_HOPS` | 0 to 3. Required when `GATEWAY_PUBLIC_URL` is not `localhost`, `127.0.0.1`, or `[::1]`. Set 1 behind one proxy, such as Railway, so rate limits see the client address. With 0 behind a proxy, every client shares one rate-limit bucket. Defaults to 0 on localhost. |

Boot refuses `TURNKEY_API_PRIVATE_KEY`, `KEYSTORE_PATH`, `KEYSTORE_PASSWORD`, `WHALE_BROADCAST`, and `EXECUTOR_AUTH_TOKEN`, because the gateway holds no signing credential. `HOSTED_LIVE` throws until ADR 0003 is accepted.

Sessions are a `__Host-` cookie that is `HttpOnly`, `Secure`, and `SameSite=Lax`. Postgres keeps only the SHA-256 of the token. A session ends after 12 hours idle or 7 days. A `POST` to `/api/` or `/auth/` from another origin gets 403.

### Wallets and agents

`POST /api/wallets` with `{ "label", "level" }` creates a pending wallet with live execution off. Both `enclave` and `self_hosted` start with every network advertised by `GET /api/meta`. Existing wallets keep their saved policies. Swaps are the default action unless the owner selects others. Chain membership does not override router, fee or execution checks. `smart_account` remains unavailable.

On the wallet detail page, the owner can choose **Go live** for an active enclave wallet or **Go offline** to return to preview. Both require a passkey. Going live checks the gateway's `KILL_SWITCH` and the `kill_switch` row when the executor's `control_flags` table exists in the gateway database. The gateway cannot see a switch set only in the executor environment or a separate database. The executor still checks its switches before sending. Freezing or enabling a kill switch leaves **Go offline** available.

`POST /api/wallets/:id/agents` with `{ "name", "limits" }` creates an agent and returns its API key once, as `whale_<id>_<secret>`. Postgres keeps the SHA-256 of the secret. The limits must sit inside the wallet policy. The limit that applies at send time is the intersection, because the policy can narrow later. `POST /api/agents/:id/rotate` replaces the key. `POST /api/agents/:id/revoke` stops the agent and every credential it holds.

### MCP over HTTP

`POST /mcp` speaks MCP Streamable HTTP with JSON replies and no server stream. An agent sends `Authorization: Bearer whale_...`. A missing or bad key gets 401 with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`. A request with a foreign `Origin` gets 403. Versions `2026-07-28`, `2025-11-25`, `2025-06-18`, and `2025-03-26` are accepted.

The tools are `wallet_status`, `deposit_address`, `balance`, `quote`, `swap`, and `transfer`. Before anything leaves the gateway, a tool must stay inside the agent's chains and actions, the wallet's slippage cap, its token list, and, for a transfer, its destination list. A refusal is an audit event. `swap` and `transfer` are plans: the executor answers with the route a swap would take, or the transfer it would send, and signs nothing.

To enable quotes, set `HOSTED_EXECUTOR_URL` (the executor's private address) and `HOSTED_SERVICE_TOKEN` on the gateway, and the same `HOSTED_SERVICE_TOKEN` on the executor. The token must be at least 32 characters and must differ from `EXECUTOR_AUTH_TOKEN`. The executor accepts it on `POST /hosted/commands` only.

### OAuth for MCP clients

A client that only knows the URL `https://<gateway>/mcp` gets the 401 challenge, reads `/.well-known/oauth-protected-resource/mcp`, then `/.well-known/oauth-authorization-server`. The issuer is the bare origin.

A client registers in one of two ways:
- By its metadata document URL as `client_id`. The gateway fetches it over https only, from a host that resolves only to public addresses, with no redirects, 64 KiB at most, and a five-second total deadline, and caches it for an hour. A document that fails to load or validate is not fetched again for a minute. The document's `client_id` must equal its URL.
- Through `POST /oauth/register`, which the MCP spec now marks deprecated.

Redirect URIs must be https, a loopback `http` address, or an app scheme such as `cursor://`. A redirect must match a registered URI exactly, except that a loopback redirect may use any port (OAuth 2.1 8.4.2).

`GET /oauth/authorize` checks the client and the redirect URI before anything can go back to the client. It requires PKCE `S256` and the `resource` `https://<gateway>/mcp`. Every client registers itself, so an error at this step renders on the gateway and never redirects. It then sends the browser to `/connect?request=<id>`. That page reads `GET /oauth/requests/:id`, shows the client name and the redirect host, warns on localhost, and signs the user in with Google if needed. The user picks a wallet and the agent limits and calls `POST /api/oauth/requests/:id/approve`, which creates the agent and a five-minute single-use code. The redirect carries `code`, `state`, and `iss`. To refuse, the page calls `POST /api/oauth/requests/:id/deny`, and the redirect carries `error=access_denied`, `state`, and `iss`. Deny needs no session, because refusing grants nothing and the request id is 256 random bits. Approve needs a session. Both calls need a same-origin `Origin` header.

`POST /oauth/token` with form fields covers two grants:
- The authorization code grant returns a one-hour access token `wat_...`, bound to the MCP resource, and a 30-day refresh token `wrt_...`.
- A refresh rotates both tokens.

A replayed code, or a refresh token presented after rotation, revokes every OAuth token of that agent. This holds even a moment after rotation, so a client that refreshes twice at once with the same token loses its grant and must authorize again. `POST /oauth/revoke` on an access token revokes that token. On a refresh token it revokes every OAuth token of that agent, because the agent is the grant (RFC 7009 2.1). The tokens are stored as SHA-256 only. Each new authorization request deletes OAuth requests, codes, and tokens that expired more than a day ago. The day keeps replay detection working for a late replay.

### Passkeys

`POST /api/passkeys/options` returns creation options for an ES256 passkey, with this origin's host as the relying party and user verification required. `POST /api/passkeys` with `{ credential, label }` verifies the response in `node:crypto`, with no WebAuthn library. The check covers the challenge (single use, five minutes), the origin, the relying-party hash, user presence and verification, and the credential id. Whale stores the public key and the counter. Only the first passkey registers on the session alone. Once the account has one, the request also carries `assertion`, a step-up from an existing passkey bound to `{ kind: "passkey.add", credentialId }` with the new credential id. Without it the answer is 428 `step_up_required` and the registration challenge stays unused, so the client can step up and resend the same registration. A wrong or used assertion answers 403 `step_up_failed`.

A sensitive action asks for a step-up. `POST /api/passkeys/step-up` with `{ action }` returns a challenge bound to the SHA-256 of that action. The route that performs the action recomputes the hash and calls `verifyStepUp`, so an assertion approves that one action once. A counter that does not move forward is refused, unless the authenticator never counts, which is the case for synced passkeys.

### Enclave wallets

An enclave wallet takes three steps. Each step reads or writes Turnkey, and none gives Whale root.

1. `POST /api/wallets/:id/enclave/options`, then `POST /api/wallets/:id/enclave` with `{ credential, label }`. The gateway verifies the new passkey, then creates a Turnkey sub-organization:
   - The only root user is `owner`, holding that passkey, with a quorum of one.
   - Email, SMS, and OTP sign-in are disabled, so the passkey is the only way in.
   - One HD wallet holds an EVM account and a Solana account.

   The addresses are stored and the wallet stays `pending`.

   The gateway frees a wallet and deletes its new passkey only when it knows Turnkey created nothing. A lookup that finds nothing is not that proof, because a Turnkey activity can stay pending after the lookup runs. Every release writes a `passkey.removed` audit event with the reason.
   - The gateway submits the create and stores Turnkey's activity id on the wallet before it polls. From then on, every options or create call reads that activity. Completed records the sub-organization and answers 409 `enclave_exists`. Failed or rejected frees the wallet, and the create answers 502 `turnkey_refused`. Anything else answers 409 `enclave_in_progress` and changes nothing.
   - Only an error on the submit request itself proves that no activity exists. Turnkey refused it (HTTP 400, 401, 403, 404, 422, or 429, or gRPC 3, 5, 7, 8, 9, or 16) and the create answers 502 `turnkey_refused`. Or the connection never opened (connection refused, DNS failure, or connect timeout) and the create answers 503 `turnkey_unreachable`. An error while polling is never proof, because Turnkey already holds the activity. Any other submit error, and any error while polling, answers 409 `enclave_in_progress`, changes nothing, and is logged.
   - With no activity id stored (a timeout, a lost response, or a crash during the submit), the claim is held for two minutes. After that, the next call asks Turnkey for sub-organizations whose root holds the claimed passkey (`list_suborgs` with `CREDENTIAL_ID`). One match is recorded. Two or more answer 409 `enclave_conflict`, and an operator must pick the right one in Turnkey. The lookup asks for Turnkey's largest page, 100 sub-organizations. A full page also answers 409 `enclave_conflict` and frees nothing, because the match could be on a page Whale did not read. With no match, the wallet answers `enclave_in_progress` until the claim is 24 hours old, and only then is it freed.

   The 24-hour bound covers the time a submit Whale never heard back from can still become a sub-organization. On Whale's side, a hung submit ends within about ten minutes, because Node's fetch gives up after 300 seconds without response headers and after 300 seconds between body chunks. The parent organization runs no consensus policy, so a create Turnkey receives is expected to settle in seconds. The staging run must confirm that. 24 hours is far above both. The cost is that a user whose create never reached Turnkey waits a day to retry that wallet, or makes a new one. If the parent organization ever adds a consensus policy for sub-organization creation, this bound no longer holds.
2. The browser, signed with the user's passkey, adds the delegate user and the policies that `GET /api/wallets/:id/enclave/delegation` returns. The delegate holds the executor's API key (`TURNKEY_DELEGATE_API_PUBLIC_KEY`). The policies are `turnkeyPolicyDocument` scoped to that user, the sub-organization's wallet, and the EVM chains in the wallet policy.
3. `POST /api/wallets/:id/enclave/confirm`. The gateway reads the sub-organization and activates the wallet only if all of these hold: the owner is the sole root and holds the registered passkey; exactly one user holds Whale's key, is not root, and holds nothing else; and the allow policies are exactly the rendered ones. Otherwise it answers `delegation_not_safe` with the problems, and writes an audit event.

The gateway needs these variables:
- `TURNKEY_PARENT_ORGANIZATION_ID`, `TURNKEY_PARENT_API_PUBLIC_KEY`, and `TURNKEY_PARENT_API_PRIVATE_KEY`. The parent key creates sub-organizations and can read them. It cannot sign inside one, because the sub-organization's only root is the user's passkey.
- `TURNKEY_DELEGATE_API_PUBLIC_KEY`, and the same `ROUTER_ALLOWLIST_JSON`, `MAX_NATIVE_VALUE_WEI`, and `EVM_FEE_LIMITS_JSON` the executor uses. If the gateway's fee limits differ from the executor's, Turnkey refuses transactions the executor already approved, or allows higher fees than the executor does.

Without these variables the enclave routes answer `enclave_unavailable`.

### Policy changes and freezing

`PUT /api/wallets/:id/policy` takes `{ baseVersion, document, assertion? }`. A stale `baseVersion` answers 409.

- **Narrowing** applies immediately without a passkey.
- **Widening** without an assertion answers 428. The client asks `POST /api/passkeys/step-up` for `{ kind: "policy.widen", walletId, baseVersion, document }`, signs it, and sends the assertion. An invalid assertion returns 403. A valid owner assertion applies the exact document immediately.

Both changes advance the policy version and supersede any pending widening. For changes scheduled before immediate approval rolled out, use `GET /api/wallets/:id/policy/pending` to inspect the change or `DELETE` on the same path to cancel it. Each gateway sweeps remaining due changes once a minute. A change applies only on the version it was approved against. Otherwise it is marked superseded.

Two routes freeze, with no passkey needed:
- `POST /api/wallets/:id/freeze` stops every agent of that wallet at once.
- `POST /api/account/freeze` freezes every wallet of the account. The account itself stays usable, so the owner can still sign in and unfreeze.

`POST /api/wallets/:id/unfreeze` needs a step-up for `{ kind: "wallet.unfreeze", walletId }`.

An enclave wallet's Turnkey policy can drift from its wallet policy after a change. `GET /api/wallets/:id/enclave/delegation` reports `inSync`, `delegatePolicyIds` (the policies that name Whale's delegate) and, when the allow policies differ from the rendered set, `stalePolicyIds`. The policy editor then shows a banner. Under the owner's passkey, the dashboard deletes the stale allow policies (`DELETE_POLICIES`) and creates the rendered set (`CREATE_POLICIES`). `POST /api/wallets/:id/enclave/resync` reads Turnkey back and records `wallet.delegation_resynced` only when the state is exactly right and the delegate is the one approved at activation; otherwise it answers 409. Until then, Turnkey keeps the old rules: a chain added in the app stays refused, and a chain removed in the app is still refused by the app policy.

### Approvals and activity

A hosted `swap` is priced by what it sells, and a hosted `transfer` by what it moves. Whale prices the send itself and never uses a price, route, or quote the agent supplies:
- A USDC, USDT, or USDB amount counts one dollar per token.
- Any other token, native ETH or SOL included, is priced by two quotes from the executor's aggregator race. Each sells into the chain's dollar asset with the wallet as taker and ignores the agent's slippage. For these pricing quotes only, the race keeps every provider's answer and takes the largest output. Every other quote, the hosted swap's route included, keeps the race's usual choice. One quote sells the whole amount and one sells a thousandth of it. The estimate is the larger of the whole quote and the small quote times 1,000, so price impact on a large amount cannot lower it. The swap's own route quote is never used, because the agent picks its buy token and slippage.
- A send Whale cannot price is refused with a reason that says so: a chain with no dollar asset, no route, a quote failure, or a token with no market. No approval is created and nothing reaches the executor's send path.

Then the caps apply, the same for swaps and transfers:
- Above the agent's effective per-transaction cap, it is refused, even if approved.
- A send that would take the agent's total for the UTC day above its effective daily cap is refused, even if approved. So is one that would take the wallet's total, across all its agents, above the wallet's daily cap. A send counts once it is planned. A retry with the same `idempotencyKey` of a send already counted does not count again, is not priced again, and does not run again. It gets the answer stored in the executor's journal, even when quotes fail and even when its approval is spent. If the journal has no record of the send, the retry is refused and nothing runs.
- Only when the wallet has an `approvalAboveUsd` and the estimate is above it does the send return `approval_required` with an approval id. The agent calls again later with the same `idempotencyKey`. With no threshold, no send waits for a human.

The owner sees pending approvals at `GET /api/approvals?status=pending`:
- Approving needs a passkey step-up for `{ kind: "approval.approve", approvalId, command }`.
- Denying needs none.
- An approval lasts an hour, approved or not. Its expiry is a condition on `expires_at` in every read, so a request past its hour is listed under `?status=expired`, not `?status=pending`, with no read or sweep to update it. One retry of the exact command claims it before the executor runs. A claimed approval does not expire. It becomes spent when the executor runs the send, even when the answer is `skipped`, `would_swap`, or `would_send`. It returns to approved when the executor answers 4xx or reports that the send never started. A retry of a spent approval gets the send's stored answer. A new send needs a new `idempotencyKey`. The same `idempotencyKey` with a different command is refused.

The agent sees its own open requests, pending or approved and not yet claimed, with the MCP tool `pending_requests`. It cancels one with `cancel_request` and its `approvalId`. A cancel marks the request denied and writes the same `approval.denied` audit event and webhook as an owner denial, with actor `agent`. A request still pending or approved holds no reservation, so a cancel has nothing to release. A claimed request is refused, because its send is already running. A retry of a cancelled or denied `idempotencyKey` is refused at once and asks for a new key. An agent cannot see or cancel another agent's requests.

Each priced send reserves its USD amount before the executor runs, under the wallet's lock, so two sends cannot both fit the same headroom. The daily totals count reserved and committed rows. An executor answer of `skipped`, `would_swap`, or `would_send` releases the reservation, because nothing was sent. Any other answer commits it. A retry of a released key asks the executor's report first and returns the stored answer when the send ran, without pricing it or asking the owner again. A 4xx from the executor releases it. A timeout, a 5xx, or a crash leaves the reservation and the claim in place, and a retry of that key answers `settling`. Every 30 seconds the gateway asks the executor's `/hosted/reports` route about each reservation older than a minute, and settles it from the report. If the executor does not answer, nothing is released.

The executor records each hosted send in its `hosted_sends` table, keyed by agent and `idempotencyKey`, before it runs the send. The table lives in the executor's `DATABASE_URL`, so an executor without one refuses hosted sends with 403 and answers reports with 503. A report answers from that record:
- `executed` settles the reservation from the stored answer, by the same rule as a direct answer. `skipped`, `would_swap`, and `would_send` release it, and any other answer commits it.
- `in_progress` leaves it reserved.
- `not_started` releases it. The executor first records that the key is settled for every request issued before the sweep, so a request that arrives later is refused with 403 and never runs.

Each send carries `issuedAt`, the gateway's reservation time. The executor refuses a send older than the same one-minute grace with 403, which releases the reservation once. A send that throws is recorded as not started, which holds only while the hosted route cannot sign or post. A shutdown waits for a started send inside the drain window.

A send whose executor died after it was recorded as started stays `in_progress`. Its reservation keeps counting toward that UTC day's caps and its approval stays claimed, so retries of that key answer `settling`. Nothing settles it automatically. Check `hosted_sends` on the executor for rows in `started`.

Deploy the executor and the gateway together, executor first, and set the executor's `DATABASE_URL` before either. Both mismatched pairs fail closed, but hosted swaps and transfers are refused until both are on this version. An older gateway sends no `issuedAt`, so this executor refuses each send with 400 and the gateway releases it. A gateway on this version sends `issuedAt`, which an older executor also refuses with 400, and cannot read an older executor's reports, so it keeps those unsettled reservations until that UTC day ends.

`GET /api/activity` lists the account's audit events, newest first, 50 at a time with `before=<id>`. Refusals are listed with everything else. `walletId=<uuid>` and `agentId=<uuid>` narrow the list. `status=` takes `planned` (a swap or transfer plan), `refused` (the gateway refused an agent tool call, a quote included), `requested`, `approved`, or `denied` (approval requests and their answers). Each event carries its `status`, which is null for every other action, `mcp.send_settled` included.

### Webhooks and backup passkeys

`POST /api/webhooks` with `{ url, format, events }` registers up to five endpoints per account, and returns a signing secret `whsec_...` once. It is stored sealed under `GATEWAY_SECRET`, so rotating that secret breaks existing webhooks.

The URL rules: https on port 443, a host name, and no credentials. Each delivery resolves the host itself, refuses private, loopback, link-local, and mapped addresses, connects to the address it checked, follows no redirects, reads at most 4 KB of the answer, and gives up after 5 s in total. A 2xx with a longer body still counts as delivered.

What a delivery carries:
- **`whale` format:** the audit event as JSON. `Whale-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">` and `Whale-Event-Id` are the headers.
- **`slack` format:** `{ "text": ... }`.

A receiver of the `whale` format must check three things before it acts on a delivery. The signature alone does not stop a replay, because a captured request still carries a valid signature.
1. Recompute the HMAC-SHA256 of `"<t>.<raw body>"` with the secret and compare it with `v1` in constant time. Use the raw body bytes, not re-serialized JSON.
2. Refuse the delivery when `t` is more than 300 seconds from the receiver's clock. Each retry is signed with a new `t`, so a short tolerance does not drop retries.
3. Record each `Whale-Event-Id` once the delivery has been handled, and answer 2xx without acting again when a recorded id arrives. A retry keeps the same id, so this also absorbs a delivery that was handled but whose 2xx was lost. Do not record an id before the action succeeds: if the action fails and the receiver answers non-2xx, the retry must be handled, not dropped. Keep ids for at least 24 hours, because retries run for about 8.6 hours after the first attempt.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyWhaleWebhook({ secret, rawBody, signatureHeader, nowSeconds = Math.floor(Date.now() / 1000), toleranceSeconds = 300 }) {
  if (typeof signatureHeader !== "string") return false;
  const parts = Object.fromEntries(signatureHeader.split(",").map((part) => part.split("=", 2)));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || typeof parts.v1 !== "string") return false;
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

After `verifyWhaleWebhook` returns true, handle the delivery and insert its `Whale-Event-Id` in the same database transaction, with a unique constraint on the id. If the id is already there, answer 2xx and do nothing. If the action fails, the transaction rolls back, the id is not recorded, and the retry is handled.

A delivery is queued in the same statement that writes its audit event. Each gateway sends due deliveries every 15 s. A non-2xx answer retries after 1 minute, 5 minutes, 30 minutes, 2 hours, and 6 hours, then gives up. A webhook disables itself after 50 consecutive failures, and its queued deliveries give up with it. `POST /api/webhooks/:id/test` pings one endpoint.

Settings adds a backup passkey on Whale, approved by an existing passkey. Whale keeps the backup's attestation, so each enclave whose Turnkey owner lacks a backup can add it later through `CREATE_AUTHENTICATORS_V2`. Any passkey the owner holds approves that request. Settings has a button that adds the missing backups to every enclave, and enclave setup adds them to a new enclave before it confirms.

### Self-hosted signers

A `self_hosted` wallet starts `pending`. The dashboard asks for a passkey step-up, `{ kind: "signer.register", walletId }`, and then `POST /api/wallets/:id/signer/code` returns a ten-minute code. A passkey is required because whoever registers decides the wallet's deposit addresses. On the user's machine, `whale-signer connect` posts both addresses and both proofs to `POST /signer/v1/register`.

The gateway accepts the registration only if all of these hold:
- The code is unused, unexpired, and for this wallet. It is spent on the first try, right or wrong.
- The EIP-191 signature recovers the EVM address.
- The ed25519 signature verifies under the Solana address.

It then stores the addresses, activates the wallet, and returns a signer token `wsig_...` once.

`whale-signer serve` long-polls `GET /signer/v1/jobs?wait=25` with that token and answers on `POST /signer/v1/jobs/:id/result`:
- A job is leased for 60 seconds. An unanswered lease goes back to the queue.
- A frozen wallet's signer still authenticates but gets no work.
- A revoked signer gets 401.
- An answer is stored only while the wallet is active and the job has not expired. A signed answer must sign exactly the job's payload with the registered key, or it gets 422.
- A long-poll ends when its client hangs up, so no job is leased to a closed connection.

Nothing creates signing jobs while hosted live is closed. `enqueueJob` is what the live path will call.

## Start the executor

`EXECUTOR_AUTH_TOKEN` is required and must be at least 16 characters.

```bash
export EXECUTOR_AUTH_TOKEN='a token of at least 16 characters'
pnpm run start:executor
```

The executor listens on `127.0.0.1:8788` by default, the address `.mcp.json` uses. `HOST` and `PORT` change it. The Docker image sets `HOST=0.0.0.0` and `PORT=8080`, so a container stays reachable on its private network.

`GET /health` returns `{"ok":true}`. `GET /status` with that bearer returns the public config, including `live`. With `WHALE_BROADCAST` unset, `live` is false.

## Use the CLI

`pnpm run start:cli` runs `node dist/src/cli.js`.

```bash
pnpm run start:cli quote --sell-chain base --sell-address 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 --sell-symbol USDC --sell-decimals 6 --buy-chain base --buy-address 0x4200000000000000000000000000000000000006 --buy-symbol WETH --buy-decimals 18 --sell-amount 1 --slippage-bps 50
```

`swap`, `bridge`, `balance`, `perp-positions`, and `transfer` are the other commands. A dry-run swap returns `would_swap` with the best signable route, or `skipped` with the reason, such as no quote, a disabled chain, or the slippage cap. It signs and broadcasts nothing.

```bash
pnpm run start:cli bridge --from-chain base --to-chain arbitrum --asset USDC --amount 10000000 --to <owner address>
```

`bridge` asks LI.FI, Across, and Relay for a route and prints the routes ranked by fee with a plan whose `broadcast` is false. The destination must be on `OWNER_WITHDRAW_ADDRESSES` and on an enabled chain. The sender is `TURNKEY_EVM_ADDRESS` or `TURNKEY_SOLANA_ADDRESS`. Each provider gets `BRIDGE_QUOTE_TIMEOUT_MS` (3000). A slow or failing provider is dropped and the others still rank.

```bash
pnpm run start:cli bridge --from-chain base --to-chain arbitrum --asset USDC --amount 10000000 --to <owner address> --live --idempotency-key <key>
```

`--live` signs the cheapest LI.FI or Across route through whale-signer, as the README's Live bridges section describes. It needs `WHALE_SIGNER_KEYSTORE` and `whale-signer serve` polling the URL the CLI prints. It is refused before any quote when it is above `MAX_USD_PER_TRADE` or `MAX_BRIDGE_USD`, and an unset cap is unlimited. With `WHALE_BROADCAST` unset the result is `signed` and nothing is sent.

## Start MCP

`pnpm run start:mcp` speaks stdio. The tools are `wallet_status`, `quote`, `swap`, `bridge`, `balance`, `perp`, `perp_positions`, `transfer`, `bitcoin_wallet`, `portfolio`, `find_token`, `send_bitcoin`, `caps`, `ready`, and `verify_tx`.

`wallet_status` reads `GET /status` on `EXECUTOR_URL`. The default in `.mcp.json` is `http://127.0.0.1:8788`. Set `EXECUTOR_AUTH_TOKEN` to the executor token. `swap` and `transfer` stay dry-run in this server.

## Load Turnkey

Do this when you intend to broadcast. Do not paste keys into chat.

1. In Turnkey, create an organization and a wallet with an Ethereum account and a Solana account.
2. Create an API user that can sign and nothing else. Store the private key in `TURNKEY_API_PRIVATE_KEY`. Set `TURNKEY_API_PUBLIC_KEY`. Set `TURNKEY_ORGANIZATION_ID` for the legacy single signer only. Hosted signing always uses `wallets.turnkey_sub_org_id`.
3. Copy the addresses into `TURNKEY_EVM_ADDRESS` and `TURNKEY_SOLANA_ADDRESS`.
4. Approve each router once with the root quorum, then set `APPROVAL_CACHE_JSON` to those allowances. Set `ZEROX_SETTLER_ALLOWLIST_JSON` before enabling live swaps. Read the current taker-submitted Settler from the 0x deployer `0x00000000000004533Fe15556B1E086BB1A72cEae` with `ownerOf(2)`, and keep the previous one from `prev(2)` during a rotation.
5. Set `WHALE_BROADCAST` to the exact string `true` only after `DATABASE_URL` is set. Boot throws `live mode requires Turnkey` when the signer is missing. Boot throws `live mode requires DATABASE_URL so the daily cap survives restart` when the database URL is missing.

Every EVM signature, including a fee-bumping replacement, must stay within its chain's fee limit: `gas` at or under `maxGas`, and `maxFeePerGas` at or under the chain's `maxFeePerGas`. `maxPriorityFeePerGas` may not exceed `maxFeePerGas`. The defaults are in `DEFAULT_EVM_FEE_LIMITS` in `src/chains.ts`. To change a chain, set `EVM_FEE_LIMITS_JSON` on both the executor and the gateway, or set `evmFeeLimits` in `WALLET_DEPLOYMENT_MANIFEST_JSON` when the executor uses a manifest. Boot fails when the manifest and `EVM_FEE_LIMITS_JSON` disagree. An override is refused for Optimism, Base, Blast, and Scroll. Each enclave wallet keeps the limits from its own delegation, so a change reaches an active wallet only after its owner re-runs delegation. Use for example `{"137":{"maxGas":"<gas>","maxFeePerGas":"<wei>"}}`. Values are whole numbers in gas units and wei. A chain with no limit is unlimited: Whale signs it with no gas or fee bound. Optimism, Base, Blast, and Scroll also charge a separate L1 data fee that no transaction field caps. Optimism, Base, and Scroll each carry a fixed L1 fee budget, `l1` in `DEFAULT_EVM_FEE_LIMITS`, with a calldata cap: 20,480 bytes on Optimism and Base, 4,096 bytes on Scroll. A transaction with more calldata is refused, because the budget covers only a transaction at or under the cap. Blast has no limit and no budget, so its gas and L1 fee are unlimited. Blast announced its wind-down on 2026-10-02, `rpc.blast.io` no longer resolves, and on 2026-11-25 the two public RPCs that still answered served a head about 12 hours behind the wall clock that did not advance for minutes. A transaction signed for it may never land. Blast is off by default. An L1 data fee chain without a budget has no calldata cap, and live boot starts with it enabled. The Turnkey EVM policy renders an L2 gas clause for each chain with a fee limit, and a clause with no fee bound for a chain without one. Turnkey cannot see the L1 fee or the calldata length, so for an enclave wallet that bound comes only from Whale's code (see the threat model). An active enclave wallet reaches these chains only after its owner re-runs delegation. Quotes and dry-runs remain available.

To check each budget against the live fee oracles, run `node scripts/l1-fee-budget.mjs`. It builds the largest transaction the policy signs, with random calldata at the cap, and reads `getL1Fee` with `eth_call` twice: at today's L1 prices, and with the oracle's L1 base fee and blob base fee overridden to 20 gwei and 2 gwei. Those stress prices are about twice the highest Ethereum base fee (9.15 gwei) and three times the highest blob base fee (0.65 gwei) sampled over the year to 2026-11-19. The script exits non-zero when a stressed fee is above its budget. It reads `RPC_URL_<chainId>` and falls back to the chain's public RPC.

zkSync Era takes the same type-2 transactions as the other EVM chains. Its fee limit is 6,000,000 gas at 0.25 gwei. zkSync prices pubdata inside gas, so `gas × maxFeePerGas` bounds the whole fee and no L1 budget is needed. 0x and KyberSwap do not route on zkSync, so swaps come from LI.FI. A LI.FI swap is signed only when its calldata is a GenericSwapFacetV3 call that Whale decodes and `ROUTER_ALLOWLIST_JSON` lists the LI.FI diamond for chain 324, `0x341e94069f53234fe6dabef707ad424830525715`. Every swap step must also call a contract in the LI.FI step table, `LIFI_STEP_TARGETS` in `src/signing-policy/lifi-targets.ts`, and all fee steps together may forward at most 50 bps of what the swap deposits. A quote that names another contract is not signable. Both signers read one table that `node scripts/lifi-step-targets.mjs` generates from the diamond's `getAllContractSelectorPairs()` on chains 1, 10, 324, 8453, and 42161. CI and a daily schedule run `node scripts/lifi-step-targets.mjs --check` to compare the committed table with the chains. It exits 1 and names each address to add or drop when LI.FI changes its allowlist. To accept the change, run `node scripts/lifi-step-targets.mjs`, then `node signer/vectors/generate.mjs`. A contract whose selectors match no family in that script stays out until someone reviews its source and adds the family. The Turnkey policy renders no zkSync clause and hosted wallets leave zkSync out until gate #80, so zkSync stays `dry_run` unless `SUPPORT_TIERS` says `zksync:live`. `node scripts/zksync-live-proof.mjs` signs zkSync swaps and transfers with whale-signer, checks each one with `eth_estimateGas` and `eth_call` against mainnet state, and broadcasts nothing.

Ethereum and Monad are off by default. Ethereum gas costs far more than the other EVM chains, so an agent trades on the cheaper chains unless the operator sets `ENABLED_CHAINS=ethereum`. Blast is deprecated. Blast [announced the shutdown](https://www.coindesk.com/tech/2026/10/02/once-a-usd2-billion-ethereum-layer-2-blast-is-shutting-down-after-assets-plunge-98) on 2026-10-02, interface withdrawals ended on 2026-10-26, and [Alchemy ended Blast support](https://www.alchemy.com/docs/reference/blast-deprecation-notice.md) on 2026-10-26. Legacy configuration that opts into Blast is ignored. The network identifier remains available for historical records. `DISABLED_CHAINS` wins over `ENABLED_CHAINS`.

`pnpm test` does not call an exchange and does not broadcast. For the kill switch and for revocation, read [Threat model](threat-model.md).

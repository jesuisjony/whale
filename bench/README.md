# Whale benchmark

Times whale's hot paths in dry-run against a local mock of every vendor and RPC, so network I/O does not dominate.

## PayBox comparison

These tasks compare MCP discovery and error recovery. No paired results are published. The local Whale timings below cannot establish a PayBox comparison.

Use the same MCP client and protocol version for both runs. Record the public client and server versions, transport and date. For Whale, build the revision linked on the site with `pnpm install --frozen-lockfile && pnpm run build` and start `node dist/src/mcp-server.js` over stdio in a clean checkout without credentials. For PayBox, use a versioned public MCP test endpoint or local test server with an empty profile. If a comparable public setup is unavailable, leave the pair unreported.

Run these steps in order for each server. Start with one fresh session per server. Use a new JSON-RPC ID for each request. Follow pagination until there is no next cursor.

| Task | Request and observable check |
| --- | --- |
| Connect | Send `initialize` with protocol version `2025-03-26`, empty capabilities and client info `{"name":"comparison","version":"1.0"}`. Check the negotiated version and tools capability, then send `notifications/initialized`. |
| Discover tools | Call `tools/list` with empty parameters. Sort the returned names and check for duplicates. |
| Inspect inputs | Check each listed tool for an object input schema and verify that each required field appears in its properties. |
| Find a quote tool | Check the descriptions and schemas for a read-only swap quote with input and output assets. |
| Find a balance tool | Check for a read-only balance lookup by network. |
| Reject unknown tool | Confirm `comparison_missing_tool` is absent. Only then send `tools/call` with that name and empty arguments. Check for a protocol or tool error. |
| Recover after error | Repeat `tools/list` in the same session and compare sorted names with the first list. |
| Reconnect | Close the session, repeat initialization and discovery, and compare sorted names again. |

Never invoke a listed tool. Publish only paired pass or fail observations with public setup instructions and revisions. Omit private runs, session data and raw responses.

## Replay paper requests offline

Run the paper suite from the repository root. The trailing colon selects only the strategy rows.

```sh
bun run bench --filter paper: --out paper-day.json
```

Add `--json` for JSON on stdout. Use `--compare paper-day.json` on a later run to compare fill latency. Use the same iteration count, warmup count, fixtures and host for both runs.

The suite calls Whale's paper handlers with fixed requests and synthetic provider recordings. Lee submits a Binance perpetual order. Fomo swaps on Solana. Ichiro submits a forward paper swap on Base. Every fourth swap lacks a price so the report exercises unpriced skips. These fixtures describe local replay conditions. They cannot establish live provider latency or strategy performance.

Each strategy has two rows. Cold decodes provider data on each request. Warm reuses decoded data even with `--warmup 0`. Both run in the same process. Warmup requests do not contribute samples.

### Read the daily JSON

Save one report per UTC day. `paperDayUtc` is the run completion date. Select `results[]` by `paper.strategy` and `paper.phase`. Each report covers one invocation. Whale keeps no history. Strategy repositories own signal timing, booking and PnL.

| Field | Meaning |
| --- | --- |
| `ok`, `errors`, `paper.skips` | Fills, failures and skipped requests. A failure makes the command exit nonzero. |
| `paper.unpriced` | Skips with no price, already included in `paper.skips`. |
| `stats` | End-to-end time for fills, including queue and quote. |
| `paper.queue` | Event loop wait before dispatch for fills and skips. |
| `paper.quote` | Local provider lookup time for fills and skips, including cold decoding. |
| `paper.quoteAge` | Age at replay in the recorded timeline. Missing prices contribute no age. |

Read `p50Ms` for the median and `p95Ms` for the 95th percentile. An empty distribution is `null`. Queue and quote percentiles describe separate distributions and need not sum to total latency.

## Run it

```sh
pnpm run build
node bench/run.mjs                          # every scenario, default sample counts, about 1 minute
node bench/run.mjs --root ../other-checkout # any checkout with a built dist/
node bench/run.mjs --only cli-cold,mcp-cold --runs 15 --json out.json
node bench/summarize.mjs a1.json a2.json a3.json -- b1.json b2.json b3.json   # before/after
```

Flags: `--root <checkout>` (default: this repo), `--runs N` (samples per row), `--only <scenario,...>`, `--json <file>`, `--mock-delay-ms N` (fixed delay on every mock response), `--mcp-think-ms N` (wait between the `tools/list` reply and the first quote call, default 0), `--cpu-prof-dir <dir>` (a V8 profile from every node process; summarize one with `node bench/cpuprofile-summary.mjs <file>`).

For an A/B, build both checkouts and alternate `--root` between them run by run, so load from other processes hits both sides.

## Safety

- Every child env is built from scratch: `PATH`, a scratch `HOME`, and the mock URLs. Nothing is inherited from the shell. `WHALE_BROADCAST`, `DATABASE_URL`, Turnkey and OKX keys throw if present.
- API keys are the string `bench`. Signing keys are generated in-process and never printed.
- `lib/net-guard.mjs` is preloaded into every whale process. A TCP connect or DNS lookup to anything but loopback throws and fails the run.
- Every RPC env name comes from the checkout's own chain table, so a new chain cannot fall back to a public RPC.

## Scenarios

| scenario | rows | what is timed | excluded |
| --- | --- | --- | --- |
| `node-floor` | node-floor | spawn `node` with the net guard and an empty script | |
| `cli-cold` | cli-cold, cli-cold-balance | spawn `dist/src/cli.js quote` (base USDC to WETH, with taker) or `balance` to exit | |
| `mcp-cold` | mcp-cold-init, mcp-cold-tools, mcp-quote-first, mcp-quote-warm | spawn `dist/src/mcp-server.js` to the `initialize` and `tools/list` replies, then the first and later `quote` tool calls in the same process | the `scripts/mcp-server.mjs` launcher's source hash (about 10 to 20 ms) |
| `quote-fanout` | quote-*-loopback, quote-*-inmem, choose-*, plan-routes, pick-route | `raceProviderQuotes` with real `fetch` over loopback, then with an in-memory fetch to isolate CPU, then route selection | process start |
| `tx-build` | evm-policy-*, evm-serialize, sol-*, hl-*, btc-plan-build | signing-policy checks and transaction building with no network | Bitcoin signing, which only whale-signer (Rust) does |
| `signing` | sign-*-first, sign-* | `keystoreSigner` sign calls. The first call is timed in 5 fresh processes. Every signature is verified after timing | verification |
| `executor-http` | executor-boot, http-* | the executor on 127.0.0.1:8788 (an ephemeral port if busy): `/health`, `/status`, and a dry-run `POST /execute` one at a time over keep-alive, then at concurrency 8 | |

Every row prints an error count and a work check (the quote's provider and amount match the mock, HTTP 200, the signature verifies). A row whose work check fails exits non-zero.

## Limiters (profiled on acb73e8)

- **Cold start (cli, mcp):** Node's ESM loader. A CLI quote loads about 770 modules, 359 of them viem, and module resolution, reading, and compiling take about 280 of its 440 ms on-CPU. Whale's own code is a few percent.
- **`/execute` at concurrency 8:** one executor thread at about 1 core. The largest whale-owned frame is `spendDay`, which builds an `Intl.DateTimeFormat` per call (about 10% of server CPU). Next come undici's outbound fetches to the mock and zod parsing.
- **Signing:** about 1 ms per op, mostly `privateKeyToAccount` re-deriving the public key per call. The keystore signer signs dry-runs only. Live signing runs in whale-signer.
- **Short runs mislead:** with under about 100 requests per phase, `/execute` c8 measures a cold JIT (207 req/s instead of about 550).

## Baseline (origin/main @ acb73e8)

3 full runs of `node bench/run.mjs` on 8 cores (Intel Xeon), Node v24.22.1. The machine is shared, and load average ranged from 3 to 8.6 during these runs. `median` is the median of the three run medians, and `run range` is their spread. `/execute` c8 throughput was 534, 536, and 698 req/s.

| row | unit | n/run | median | run range | p95 | err | work |
| --- | --- | --- | --- | --- | --- | --- | --- |
| node-floor | ms | 15 | 30.8 | 27.8-33.1 | 40.6 | 0 | ok |
| cli-cold | ms | 15 | 497.6 | 486.9-511.6 | 678.7 | 0 | ok |
| cli-cold-balance | ms | 15 | 447.3 | 420.7-580.3 | 758.5 | 0 | ok |
| mcp-cold-init | ms | 15 | 416.0 | 398.1-423.2 | 583.7 | 0 | ok |
| mcp-cold-tools | ms | 15 | 416.5 | 399.8-423.5 | 584.2 | 0 | ok |
| mcp-quote-first | ms | 15 | 69.5 | 66.5-70.2 | 93.4 | 0 | ok |
| mcp-quote-warm | ms | 75 | 4.67 | 4.23-4.71 | 17.5 | 0 | ok |
| quote-evm-loopback | ms | 200 | 1.89 | 1.51-1.93 | 4.80 | 0 | ok |
| quote-sol-loopback | ms | 200 | 0.44 | 0.30-0.48 | 0.75 | 0 | ok |
| quote-evm-inmem | us | 2000 | 293.5 | 248.8-319.3 | 573.1 | 0 | ok |
| quote-sol-inmem | us | 2000 | 22.0 | 21.8-22.2 | 43.1 | 0 | ok |
| choose-quote | us | 500 | 0.6 | 0.6-0.8 | 1.1 | 0 | ok |
| choose-signable | us | 500 | 0.5 | 0.5-0.5 | 0.7 | 0 | ok |
| plan-routes | us | 500 | 2.2 | 2.2-2.6 | 3.6 | 0 | ok |
| pick-route | us | 500 | 0.2 | 0.2-0.3 | 0.3 | 0 | ok |
| evm-policy-0x | us | 2000 | 52.7 | 52.0-66.0 | 96.3 | 0 | ok |
| evm-policy-kyber | us | 2000 | 21.5 | 20.8-29.6 | 37.4 | 0 | ok |
| evm-serialize | us | 2000 | 4.7 | 4.6-6.5 | 6.7 | 0 | ok |
| sol-policy-jupiter | us | 2000 | 420.5 | 420.3-435.0 | 842.6 | 0 | ok |
| sol-quote-layer | us | 2000 | 836.0 | 804.4-1372.3 | 1597.1 | 0 | ok |
| hl-order-build | us | 2000 | 3.7 | 3.5-3.8 | 5.7 | 0 | ok |
| hl-action-hash | us | 2000 | 12.7 | 11.9-14.6 | 22.4 | 0 | ok |
| btc-plan-build | us | 2000 | 48.9 | 47.7-49.0 | 88.7 | 0 | ok |
| sign-evm-first | ms | 5 | 5.05 | 3.20-5.14 | 7.77 | 0 | ok |
| sign-evm | us | 300 | 1021.0 | 847.2-1506.1 | 3964.7 | 0 | ok |
| sign-sol-first | ms | 5 | 5.54 | 4.30-6.91 | 12.2 | 0 | ok |
| sign-sol | us | 300 | 1395.0 | 1120.9-1403.9 | 6221.2 | 0 | ok |
| sign-hl-first | ms | 5 | 5.78 | 5.77-7.31 | 7.82 | 0 | ok |
| sign-hl | us | 300 | 1137.3 | 1070.3-1171.4 | 2448.4 | 0 | ok |
| executor-boot | ms | 1 | 652.4 | 582.9-761.0 | 652.4 | 0 | ok |
| http-health-seq | ms | 300 | 0.38 | 0.20-0.56 | 0.84 | 0 | ok |
| http-status-seq | ms | 300 | 0.38 | 0.16-0.45 | 0.89 | 0 | ok |
| http-execute-seq | ms | 300 | 2.08 | 1.90-2.58 | 4.66 | 0 | ok |
| http-health-c8 | ms | 1200 | 0.39 | 0.35-0.63 | 1.11 | 0 | ok |
| http-execute-c8 | ms | 600 | 12.6 | 10.3-13.0 | 25.4 | 0 | ok |

## Tried and rejected

| idea | measured | why not |
| --- | --- | --- |
| Rust (napi or whale-signer) for TS hot paths | largest TS CPU per op: `sol-quote-layer` 0.84 ms, keystore signing about 1 ms, `sol-policy-jupiter` 0.42 ms. `/execute` costs about 1.4 ms of CPU | each request waits on process start (about 400 ms cold) and vendor round trips. A port saves under 1 ms and adds native binaries to a wallet's supply chain. Live signing already runs in whale-signer (Rust) |
| Node compile cache in the CLI and MCP entries | CLI quote 520.9 → 514.3 ms, 5 interleaved rounds of 10, ranges 491–592 and 503–549 | inside the run-to-run spread |
| Bundling `cli.js` and `mcp-server.js` with rolldown | CLI quote about 400 → 180 ms in a one-off prototype | changes how whale ships (launcher, Docker, host manifests), and the tests run against unbundled `dist/`. Worth its own design if CLI cold start matters |
| HTTP keep-alive for vendor calls | `fetch` already reused one TCP connection for 10 sequential requests | already on, through undici's global pool |
| Parallel quote fetches with timeouts | `raceProviderQuotes` already runs providers in parallel with a per-provider timeout, a deadline, and a grace window | already done |
| Caching the keystore signer's account | `privateKeyToAccount` per sign is most of the 1 ms | the keystore signs dry-runs only, and it reveals the key per call on purpose |

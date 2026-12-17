# Independent LI.FI output policy

Both managed signing and whale-signer reject a LI.FI swap unless a trusted operator has installed a fresh Chainlink USD snapshot independently at that boundary. Neither a route provider nor a signing job may supply it. Keep snapshots outside the repository. Leave the environment unset and the route disabled if provenance cannot be established.

- `WHALE_LIFI_FEEDS` is a JSON array of objects with numeric `chain`, lowercase canonical `token` (native uses the zero address), token decimal places `units`, lowercase Chainlink USD aggregator `proxy`, feed `decimals`, and positive `heartbeat` in seconds. Pin each exact chain and token independently against the network registry. Never substitute a ticker, wrapped asset or another network. Require distinct proxies.
- `WHALE_LIFI_ROUNDS` is a JSON array of observations obtained separately from the pinned proxies through operator-controlled infrastructure. Provide numeric `chain`, `decimals`, Unix seconds `updatedAt`, the same `proxy`, provider `chainlink-usd`, and canonical positive decimal strings `roundId`, `answeredInRound` and `answer`. Require a complete round with matching IDs and reject future or expired observations.

Refresh both environments before the older observation expires and restart the processes to load changes. No automatic feed retrieval or fallback exists. Reverify mappings after proxy changes. A compromised environment can forge observations and is outside this trust boundary.

The minimum must cover the full feed-implied output of the debit, rounded up to the bought asset's smallest unit. No fee or slippage discount applies. Rust cross-multiplies in a wider integer type to avoid division and rounding. The bounded debit, answer and decimal factors fit within that type. Ordinary quotes below this floor are intentionally unavailable.

Keep live operation off. Recheck both implementations against the original redirect corpus before operational sign-off.
## Offline USD pair model

Use Chainlink USD feeds first where supported. The offline model accepts two independently configured token identities, base-unit scales, feed proxies, price scales and heartbeat bounds in seconds. Supply a trusted clock in Unix seconds. Divide the full sold value by the bought price with integer arithmetic and round up once to a bought base unit. No fee or slippage allowance is implied. The older timestamp governs subsequent review. Missing, stale, future, mismatched or incomplete observations produce no floor. Never substitute a route estimate or a presumed stablecoin peg.

The [Rust boundary checks](../signer/tests/output_review.rs) independently calculate the two fixed-scale floors. The [market tests](../test/market-observation.test.ts) reuse recorded Hyperliquid BTC and ETH oracle prices only as arithmetic inputs. All feed identities, timestamps and rounds are synthetic. The provider label cannot authenticate a response. CoinGecko public data is for comparison only. Cache lag, rate limits, aggregate prices and ambiguous asset mappings prevent its use as an outage fallback.

Before operational adoption require reviewed per-chain mappings, authenticated feed provenance, sequencer recovery checks where applicable, approved heartbeat limits, and independent confirmation that deployed routers enforce the decoded minimum for the intended recipient. Bridge admission is separate.

## Rust library callers

The signer loads the operator snapshot when parsing its trusted policy. Both CLI entry points and direct library jobs check it in `run_job` before signing or charging. Reload policy to refresh observations. Never accept policy or snapshot data from a job. Every call uses the current system clock, including replay attempts.

The positive parity fixtures supply synthetic feed extremes only inside the tests. They preserve the original signed bytes and debit assertions. A direct library regression confirms that missing observations and reversed feed values refuse the same job without a debit.

## Settlement review for #187

The Dec 17 review accepts D28 as an independent price floor. It does not establish atomic receipt by the authorized recipient. A venue quote, sufficient minimum, simulation, relay acknowledgement, or successful transaction status cannot substitute for that proof. Checking a receipt after broadcast would be too late to protect the debit.

The managed signer refuses LI.FI swaps before forwarding to its signer backend, even with fresh independent observations. Rust checks the same price floor plus an exact transaction binding in the trusted snapshot before signing or charging. Runtime policy loading supplies no binding. No environment variable, policy file or job field enables settlement. Offline parity tests supply a synthetic binding to the exact unsigned transaction alongside the fixture observations. A digest alone cannot establish delivery and must never be derived from an untrusted job to authorize execution. Direct library integrators must keep policy construction inside their trusted process.

Reconsider only after independent review proves that the deployed route atomically delivers the entire required output to the intended recipient or reverts the entire swap. Pin the network, deployed implementation and any upgradeable dependencies. Verify those guarantees on a pinned fork with the redirect corpus, comparing recipient balance changes and revert behavior. Invalidate evidence on any implementation, chain, mapping, recipient or policy change. A future trusted adapter must bind each approval to the exact chain, target, calldata, value, nonce and fees. Keep indeterminate execution charged and pending reconciliation. Never issue a compensating transfer or release budget on a caller assertion.

This restriction covers same-chain LI.FI swaps. Bridge policy and non-LI.FI routes retain their separate checks. Quote availability is not execution approval.

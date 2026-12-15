# Independent output review

This is an offline policy interface for same-chain LI.FI swaps. It does not change runtime admission. The existing signer rules run first. The independent reader receives only the chain, input and output assets and total debit decoded from the transaction. It must never read a proposed floor, asset metadata or pricing source from the job. Both implementations require an exact market match, a positive return and a fresh observation. The caller supplies the clock and freshness policy from the trusted signer process. Native assets use the existing chain convention.

An operator must still approve a price source independent of the route vendor, with authenticated observations, reviewed token identities, decimals, conservative rounding and an outage policy. Derive the required return in output base units from that source. Do not use a route quote as a second price. The fixtures exercise comparison boundaries, not real pricing. Bridge admission is separate.

Before runtime adoption, verify the deployed router actually enforces the decoded return for the intended recipient. Replay the original audit evidence in both implementations under independent review. Keep the release gate open until the trusted reader and both production callers are covered.

## Offline USD pair model

Use Chainlink USD feeds first where supported. The offline model accepts two independently configured token identities, base-unit scales, feed proxies, price scales and heartbeat bounds in seconds. Supply a trusted clock in Unix seconds. Divide the full sold value by the bought price with integer arithmetic and round up once to a bought base unit. No fee or slippage allowance is implied. The older timestamp governs subsequent review. Missing, stale, future, mismatched or incomplete observations produce no floor. Never substitute a route estimate or a presumed stablecoin peg.

The [Rust boundary checks](../signer/tests/output_review.rs) independently calculate the two fixed-scale floors. The [market tests](../test/market-observation.test.ts) reuse recorded Hyperliquid BTC and ETH oracle prices only as arithmetic inputs. All feed identities, timestamps and rounds are synthetic. The provider label cannot authenticate a response. CoinGecko public data is for comparison only. Cache lag, rate limits, aggregate prices and ambiguous asset mappings prevent its use as an outage fallback.

Before adoption require reviewed per-chain mappings including wrapped assets, feed provenance, sequencer recovery checks where applicable, approved tolerance and freshness limits, Rust parity and both runtime callers. This model has no RPC transport or connection to transaction admission.

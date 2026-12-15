# Independent output review

This is an offline policy interface for same-chain LI.FI swaps. It does not change runtime admission. The existing signer rules run first. The independent reader receives only the chain, input and output assets and total debit decoded from the transaction. It must never read a proposed floor, asset metadata or pricing source from the job. Both implementations require an exact market match, a positive return and a fresh observation. The caller supplies the clock and freshness policy from the trusted signer process. Native assets use the existing chain convention.

An operator must still approve a price source independent of the route vendor, with authenticated observations, reviewed token identities, decimals, conservative rounding and an outage policy. Derive the required return in output base units from that source. Do not use a route quote as a second price. The fixtures exercise comparison boundaries, not real pricing. Bridge admission is separate.

Before runtime adoption, verify the deployed router actually enforces the decoded return for the intended recipient. Replay the original audit evidence in both implementations under independent review. Keep the release gate open until the trusted reader and both production callers are covered.

# LI.FI replay evidence, Dec 17

[Issue #187](https://github.com/jesuisjony/whale/issues/187) cites the first revision of [PR #183](https://github.com/jesuisjony/whale/pull/183). The [quote fixture at that revision](https://github.com/jesuisjony/whale/blob/f293797981c8a46022b6f6db045ef0e12d515e75/signer/vectors/lifi-quotes.json) and the copy at ef97476 share Git blob `8f2e56e2d08ea123c5881d9eeed2bfbce8e5f72a`. The adjacent step inventory contains target and spender metadata.

| Historical quote cohort | Network | Captures |
| --- | --- | --- |
| SushiSwap | ZKsync Era | 2 |
| 1inch | Base | 1 |
| SushiSwap | Ethereum | 1 |
| OKX | Optimism | 1 |
| OKX | Arbitrum One | 1 |

The [shared manifest](../signer/vectors/lifi-review.json) checks provider and network coverage. Both [TypeScript](../test/lifi-output-review.test.ts) and [Rust](../signer/tests/output_review.rs) parse the existing quotes offline. They derive synthetic equal-scale observations from the fixture count, accept a matching control, then refuse missing observations, expired evidence, absent output and output below the independent floor. No transaction is signed or submitted by these tests.

## Recovery limits

A path and text search across fetched history including the PR head did not locate the v183a scratch directory or named redirect files. The 19 successful job logs in the first revision's [CI](https://github.com/jesuisjony/whale/actions/runs/45533995111) and [security](https://github.com/jesuisjony/whale/actions/runs/45533995151) runs and the final [CI](https://github.com/jesuisjony/whale/actions/runs/45903052872), [security](https://github.com/jesuisjony/whale/actions/runs/45903052877) and [target checks](https://github.com/jesuisjony/whale/actions/runs/45903052898) contained no named evidence paths. All 786 artifacts listed during review were Gitleaks reports. Expired artifacts cannot be ruled out.

The recovered quotes establish market coverage only. They cannot establish inner recipient enforcement, reproduce the original audit outcomes or prove settlement. In particular the cohort has no named Paraswap, Kyber, Nordstern, Fly or TokenWrapper captures. Keep the live gate closed. Require the original audit bundle with provenance through a private channel and a separate authorized validation of recipient outcomes before sign-off.

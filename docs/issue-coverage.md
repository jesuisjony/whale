# Reported problems and Whale checks

The [open issue tracker](https://github.com/jesuisjony/whale/issues?q=is%3Aissue+is%3Aopen) is the current record. Report an unexpected result there. For disclosure of sensitive problems, follow [security reporting](https://github.com/jesuisjony/whale/security).

The design notes identify failure modes worth testing. The checks below use local fixtures and do not establish production reliability. A linked report describes a user's experience with a different product. Its existence does not establish the cause or indicate that it still affects that product.

| Report or scenario | Whale evidence | Remaining boundary |
| --- | --- | --- |
| [Server signing unavailable](https://github.com/MetaMask/metamask-docs/issues/3032) | [Gateway signer tests](../test/gateway-signers-pg.test.ts) | Live readiness remains gated by [the security checklist](https://github.com/jesuisjony/whale/issues/80). |
| [Repeated sign-in](https://github.com/MetaMask/agent-skills/issues/66) and [CLI login failure](https://github.com/moonpay/paybox-plugin/issues/4) | [CLI polling, denial and expiry](../test/cli-login.test.ts) and [concurrent OAuth requests](../test/gateway-oauth-race-pg.test.ts) | An external identity provider and browser need separate end-to-end verification. |
| [Monad routing](https://github.com/MetaMask/agent-wallet-plugin-template/issues/6) and [execution](https://github.com/MetaMask/agent-wallet-plugin-template/issues/7) | [Monad quote and configuration cases](../test/monad.test.ts) | A quote cannot establish settlement. |
| [Imported Solana balance](https://github.com/MetaMask/metamask-extension/issues/47534) | [Balance reads](../test/balance.test.ts) | Whale does not offer the reported recovery phrase import flow. |
| [Empty connector tool list](https://github.com/moonpay/paybox-plugin/issues/6) | [Tool discovery, schema validation, recovery and reconnect](../test/mcp.test.ts) | An external host can still fail to load its plugin. |
| [Robinhood Chain swap hangs](https://github.com/moonpay/paybox-plugin/issues/7) | [Route and dry-run swap](../test/robinhood.test.ts) | Live confirmation latency remains outside the replay. |
| [Signing window does not reopen](https://github.com/moonpay/paybox-plugin/issues/8) | [Device authorization](../test/gateway-device-pg.test.ts) | Whale uses a different authorization flow. Browser handoff still needs human verification. |

## Unverified design references

The Phantom references in the design could not be confirmed against a public tracker. Treat them as test scenarios only.

- Authentication service failure — [agent sign-in](../test/gateway-agent-signin-pg.test.ts) covers the local gateway. External service availability remains unknown.
- Rejected perpetual orders — [exchange rejection handling](../test/hyperliquid-rejections.test.ts) covers errors. [Ledger accounting](https://github.com/jesuisjony/whale/issues/191) uses pre-sign refusal for combined submissions. See the [review](hypercore-batch-review.md).
- Missing Robinhood Chain support — the dry-run route checks above cover discovery and simulated routing.
- Versioned Solana transactions — [signing refusal tests](../test/signing-refusal-chain-solana.test.ts) cover rejection paths. They do not prove universal transaction compatibility.

## Other limits

[Router output validation](https://github.com/jesuisjony/whale/issues/187) remains open. [Network fee coverage](https://github.com/jesuisjony/whale/issues/74) closed with startup checks. Deployment and delegation review remain open under #80. The [network roadmap](post-quantum.md) tracks planned signing support separately from released functionality.

## v0.2.0 applicability review

The nine linked MetaMask and PayBox reports were open at review. These are the limits of the comparisons above.

- MetaMask #3032 concerns signing after successful reads. Registration, refusal and expiry tests cover Whale's job handling. A successful balance read cannot certify signing availability.
- MetaMask #66 concerns a Google callback loop. Whale's device poll has a local deadline, tested with an indefinitely pending gateway. PayBox #4 concerns presence tokens during signing-key generation, a different step from Whale CLI authorization.
- MetaMask plugin #6 concerns Monad testnet 10143, outside the mainnet 143 fixture. #7 concerns submission after reads work. Whale's default-disabled mainnet and mocked routing cannot establish provider submission health.
- MetaMask #47534 concerns a second imported recovery phrase and a stale UI. Whale has no equivalent import path. Balance tests cannot evaluate another wallet's refresh behavior.
- PayBox #6 concerns external connector discovery after OAuth. Local MCP inventory and reconnect tests do not cover edge filtering or a real Grok session.
- PayBox #7 concerns Base to Robinhood Chain, including listing and cancelling stuck work. Whale tests same-chain routing on 4663. Hosted pending requests and cancellation do not establish cross-chain settlement or cancellation after submission.
- PayBox #8 concerns a purchase signing window after approval. Device authorization does not exercise that UI. Hosted previews cannot demonstrate signing-window recovery.

The four Phantom scenarios above remain unverified references. Whale-signer refuses combined leverage and order submissions before signing until a trusted adapter can settle the batch. The isolated hold path still charges signed work. Never refund based on an application report. See #191. Hosted perpetual trading remains unavailable under #139. Public pages should describe offline capability only. No comparison is evidence of production readiness.

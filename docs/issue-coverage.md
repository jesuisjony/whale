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
- Rejected perpetual orders — [exchange rejection handling](../test/hyperliquid-rejections.test.ts) covers errors. [Ledger accounting](https://github.com/jesuisjony/whale/issues/191) remains open.
- Missing Robinhood Chain support — the dry-run route checks above cover discovery and simulated routing.
- Versioned Solana transactions — [signing refusal tests](../test/signing-refusal-chain-solana.test.ts) cover rejection paths. They do not prove universal transaction compatibility.

## Other limits

[Router output validation](https://github.com/jesuisjony/whale/issues/187) and [network fee coverage](https://github.com/jesuisjony/whale/issues/74) need separate reviews. The [network roadmap](post-quantum.md) tracks planned signing support separately from released functionality.

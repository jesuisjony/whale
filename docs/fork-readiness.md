# Public RPC and fork readiness

Run `gh workflow run fork-readiness.yml --ref main` and inspect all four jobs in the resulting run. Use a disposable Linux runner with no accounts or operator configuration. The manual workflow needs no secrets. It downloads checksum-pinned tools, keeps local RPCs on loopback and discards the replica ledgers. For the same probes locally, run `pnpm install --frozen-lockfile`, `pnpm run build`, then `node scripts/fork-readiness.mjs TARGET` with the corresponding tools on PATH.

| Target | Evidence |
| --- | --- |
| sepolia | Verify the chain, finalized block and Multicall3 bytecode, then simulate its chain identity getter with eth_call. |
| ethereum | Read the same evidence at a finalized mainnet block. Fork it in Anvil with mining off and no funded accounts. Require matching block hash, number, code and simulation result. |
| devnet | Check genesis, validate the public system account for a finalized slot leader, and simulate an unsigned memo without signature verification. The payer stays in memory and receives no request for authorization. |
| solana | Check mainnet genesis, copy a public token mint into an isolated test validator, then check owner, initialized state, decimals and exact mint bytes. Rent epoch is local. |

The validator requires kernel support for io_uring. Its transient test infrastructure stays inside a new temporary directory. No Whale keys are loaded, no signatures are requested and no funds move. Only read methods and simulation are admitted. Results do not prove trade routing, price safety, authorization, receipt finality, deployment parity or signing. A failed or missing job blocks readiness. Repeat all probes for the candidate revision after resolving any endpoint or tool problem.

Cancel the workflow to stop the probes. Discard the runner. There is no network state to unwind. Keep live access disabled and preserve the failed run URL under #80.

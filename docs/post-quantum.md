# Post-quantum signing

Whale signs Solana with ed25519, every EVM chain and HyperCore with secp256k1 ECDSA, and Bitcoin with P2WPKH ECDSA. This page says what each network has shipped for post-quantum (PQ) security, what is still planned, and what Whale does now and later. Status is as of 2026-12-03.

Solana says that assets are safe against known attacks today and that owners need to take no action yet. Whale does not build against an interface that a network has not published.

## What Whale does today

Whale groups its chains into three signing families. Each family has one classical scheme that Whale implements and a list of reserved PQ schemes. The table is `SCHEMES` in `src/signature-schemes.ts`.

| Family | Chains | Implemented | Reserved |
| --- | --- | --- | --- |
| `solana` | Solana | `ed25519` | `falcon512`, `mldsa44`, `slhdsa128s`, `winternitz` |
| `evm` | every EVM chain and HyperCore | `secp256k1` | `erc4337-mldsa44`, `eip7702-pq` |
| `bitcoin` | Bitcoin | `p2wpkh` | `p2mr`, `shrincs` |

`WHALE_PQ_SCHEME` is a comma-separated list of scheme ids, with at most one id for each family. A family that the list does not name keeps its classical scheme. Whale reads the list once, when the config loads.

| Value | Result |
| --- | --- |
| unset or empty | Every family uses its classical scheme. Signing is unchanged. |
| `ed25519`, `secp256k1`, or `p2wpkh` | The same as unset for that family. |
| a reserved id, such as `falcon512` or `eip7702-pq,p2mr` | The config loads. Every signature in that family is refused with `SignatureSchemeUnavailable` before a signer sees the transaction. The other families sign as before. |
| an unknown id, or two ids for one family | The config fails to load. |

A reserved scheme never falls back to the classical scheme. If you ask for a PQ scheme, Whale refuses to sign in that family until it implements the scheme. A dry run signs nothing, so it still plans.

The checks run before any signature:

- Solana, EVM, and HyperCore signatures go through `withPolicy` in `src/managed-signer.ts`. The keystore, Turnkey, and whale-signer backends all sign through it.
- Bitcoin signatures go through `signBitcoin` in `src/bitcoin/send.ts`. A refused live send gives its daily-cap reservation back.

The Rust whale-signer has no scheme setting. It receives a job only after the app has accepted the scheme.

The executor's `GET /status` response, which the MCP `wallet_status` tool returns, has a `pqReadiness` object. It lists the configured, implemented, and reserved schemes for each family. It reports that recovery-key registration is pending the upstream Solana program. It also lists each chain with its upstream status and tracking issue, from `CHAIN_PQ` in `src/signature-schemes.ts`. `test/signature-schemes.test.ts` fails when `CHAIN_PQ` misses a chain that Whale supports. The status call makes no network call and signs nothing.

## Upstream status for each chain

Each row has a tracking issue in this repository.

| Chain | Live now | Planned or status | Issue |
| --- | --- | --- | --- |
| Solana | Winterwallet WOTS vault (unaudited), transaction v1 | Recovery-key program in Q1 2027, Ed25519-PoKoS | [#243](https://github.com/jesuisjony/whale/issues/243) |
| Ethereum | EIP-7702 delegation, ERC-4337 | [EIP-8141](https://eips.ethereum.org/EIPS/eip-8141) (Hegotá candidate), PQ signature precompiles, about 2029. See [pq.ethereum.org](https://pq.ethereum.org/). | [#230](https://github.com/jesuisjony/whale/issues/230) |
| OP Mainnet | EIP-7702 | ECDSA EOA deprecation in January 2036. See [the Superchain roadmap](https://optimism.io/blog/a-post-quantum-roadmap-for-the-superchain). | [#231](https://github.com/jesuisjony/whale/issues/231) |
| Base | None | Everest Base Transactions (secp256k1 only), a 2027 priority | [#232](https://github.com/jesuisjony/whale/issues/232) |
| Arbitrum One | None | No plan | [#233](https://github.com/jesuisjony/whale/issues/233) |
| Robinhood Chain | None | No plan | [#233](https://github.com/jesuisjony/whale/issues/233) |
| Polygon | None | No official plan. A Bor precompile PR is open. | [#234](https://github.com/jesuisjony/whale/issues/234) |
| zkSync Era | Native account abstraction allows a custom validator | No official plan | [#235](https://github.com/jesuisjony/whale/issues/235) |
| Linea | None | No plan | [#236](https://github.com/jesuisjony/whale/issues/236) |
| Scroll | None | No plan | [#237](https://github.com/jesuisjony/whale/issues/237) |
| Blast | None | Deprecated after shutdown. Retained for historical records only | [#238](https://github.com/jesuisjony/whale/issues/238) |
| BNB Chain | None | BEP-713 and BEP-736 drafts, testnet about January 2027. See [BNB Chain's post](https://www.bnbchain.org/en/blog/bnb-chains-next-steps-in-post-quantum-security). | [#239](https://github.com/jesuisjony/whale/issues/239) |
| Monad | None | Flexible Authentication draft. See [Monad's roadmap](https://monad.xyz/blog/post-quantum-roadmap). | [#240](https://github.com/jesuisjony/whale/issues/240) |
| HyperEVM and HyperCore | None | No plan | [#241](https://github.com/jesuisjony/whale/issues/241) |
| Bitcoin | None | [BIP-360](https://bitcoin.org/bip/360/) P2MR draft, BIP-361 draft, SHRINCS draft. No activation. | [#242](https://github.com/jesuisjony/whale/issues/242) |

The EVM and Bitcoin ids are placeholders for the shapes those drafts describe. `erc4337-mldsa44` is an ML-DSA verifier behind an ERC-4337 smart account. `eip7702-pq` is a PQ verifier delegated from an EOA. `p2mr` and `shrincs` are the BIP-360 output type and the SHRINCS signature. Whale will pick the final ids when a spec is final.

The rest of this page covers Solana, which has the nearest mainnet date.

## What Solana has shipped

- **Transaction v1.** The new format has been live since 2026-09-15. It raises the maximum transaction size from 1232 bytes to 4096 bytes, which leaves room for PQ signatures and keys.
- **PQ test cluster.** A test cluster has run with PQ signatures since 2026-10-11. It is not a public network.
- **Ed25519-PoKoS.** Anza described a zero-knowledge proof of ed25519 key ownership on 2026-04-08. It has no public SDK or RPC spec.
- **Blueshift Winterwallet.** This program is a Winternitz one-time-signature vault. It runs on devnet and mainnet today and needs no protocol change. Each spend closes the vault and opens a new one under a new root. It is not formally audited. See [the Winterwallet repository](https://github.com/blueshift-gg/winterwallet) and [Blueshift's write-up](https://blueshift.gg/research/quantum-proofing-solana).

## What Solana has planned

- **Recovery keys.** A new native program will let an owner register backup keys under Falcon-512, ML-DSA-44, and SLH-DSA-128s. If one scheme breaks, the network stops accepting it and moves the account to a key the owner still holds. The plan is Q1 2027 on devnet, testnet, and mainnet. The mainnet target is 2027-03-31. No program id, instruction layout, SDK, or RPC method is published.
- **Migration of existing wallets.** A wallet derived from a seed proves ownership with Ed25519-PoKoS and then registers a backup key. The path for an imported key that has no seed is not published.
- **SIMD-0579.** A Keccak-p1600 syscall would cut the cost of PQ verification on chain. Its status is "Idea". See [the proposal](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0579-keccak-p1600-syscall.md).
- **Quantumglow.** A hash-based replacement for BLS signatures in consensus, planned for the end of 2027. It changes validators only. Whale's signer is not affected.

Sources: [Solana is going post-quantum](https://solana.com/news/solana-is-going-post-quantum) and [Quantum readiness](https://solana.com/news/quantum-readiness).

## What Whale will do when the recovery-key program ships

Whale starts each step only after Solana publishes the program id and the instruction spec, and only after the step runs on devnet.

1. **Register a backup key.** Whale will build the registration instruction for the wallet's Solana address. The backup key will be generated and held by the signer, either whale-signer or Turnkey, never by the app. The instruction goes through screening, simulation, and the signing policy like every other live send.
2. **Migrate a seed-derived wallet with PoKoS.** When an Ed25519-PoKoS spec is published, Whale will produce the ownership proof inside the signer. It will attach the proof to the registration. Whale will never ask for or show the seed phrase.
3. **Use transaction v1.** Whale's Rust message parser accepts legacy and v0 messages only. A PQ payload needs the 4096-byte v1 format. Whale will add v1 parsing to `signer/src/solana.rs` and to the app's policy decoder together, with shared vectors.
4. **Turn on a scheme.** Whale will change the scheme's entry in `SCHEMES` in `src/signature-schemes.ts` from reserved to implemented. It will add a matching scheme to whale-signer. Both changes are security changes under the rules in `AGENTS.md`.

Winterwallet stays reserved. Whale might support it on devnet only after an audit, and only with a design for one-time-key state that survives a crash between signing and sending.

## Dependency review for v0.2.0

This classifies the open tracker requests against the [scheme registry](../src/signature-schemes.ts) and [refusal tests](../test/signature-schemes.test.ts). Roadmap dates in the tracker are estimates. Require versioned upstream documentation, activation evidence and positive and negative test vectors before reconsidering support. Account abstraction alone establishes no quantum resistance.

| Tracker | External requirement | Work possible before activation |
| --- | --- | --- |
| #230 Ethereum | Frame encoding and VERIFY semantics for EIP-8141, fork activation and a verifier | Review ERC-4337 account validation independently of native frames |
| #231 OP | Supported migration scheme and account tooling | Model EIP-7702 delegation, recovery and revocation. Initial classical authorization remains exposed |
| #232 Base | Admitted PQ authenticator and selector | Distinguish transaction format support from authenticator support |
| #233 Arbitrum and Robinhood | Nitro support and separate chain activation | Maintain separate network records even if tooling is shared |
| #234 Polygon | Scheduled Bor verifier on PoS, separate evidence for zkEVM | Review proposed costs and input bounds independently |
| #235 ZKsync | Native AA already permits custom validation. An audited validator and gas measurements are engineering and review dependencies | Specify versioned validator, account and chain binding, nonce, recovery and maximum proof size |
| #236 Linea and #237 Scroll | Each network must adopt a compatible verifier or account path | Track separately from Ethereum and from rollup proof systems |
| #239 BNB | BEP-736 interface and testnet availability | Define ERC-4337 acceptance cases for malformed proofs and excessive cost |
| #240 Monad | Accepted credential format and algorithm identifiers | Model unsupported credentials and key replacement |
| #241 HyperCore and HyperEVM | Venue action authentication and EVM verification need separate specifications | Keep both on refusal paths. An extra classical agent supplies no PQ protection |
| #242 Bitcoin | P2MR activation and a separate signature scheme. Removing a key path alone cannot secure a spend | Reuse and exposed-key warnings need local history and privacy review, independent of BIP activation |
| #243 Solana | Recovery program ID, interface and devnet vectors. PoKoS requires its own specification | Model backup registration, replacement and recovery failures without real keys |

Blast (#238) is historical only. Keep its identifier readable. No tracker authorizes adding a live scheme, silently falling back to classical signing or treating an unaudited prototype as a recovery path.

## Bitcoin output hygiene before activation

Run `node scripts/bitcoin-output-hygiene.mjs` offline with a private JSON array on standard input. Each element is a hex public output script from a distinct output in the same network's local history. Include each output once. Never supply private material or publish the input. The checker accepts canonical P2PK, P2PKH, P2WPKH, P2SH, P2WSH and Taproot scripts. Unsupported or malformed entries invalidate the report.

The tool reports repeated scripts and direct key exposure in bare public key and Taproot outputs. It does not look up addresses, persist history, or invoke a signer. Review any repeated destination before reusing it. A clean result applies only to the sample. It cannot detect exposure in a prior spend, script internals, or a different encoding of the same key. P2MR and post-quantum signing remain unavailable under #242.

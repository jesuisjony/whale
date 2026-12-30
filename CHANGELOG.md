# Changelog

## [0.26.0](https://github.com/jesuisjony/whale/compare/v0.25.4...v0.26.0) (2026-12-30)


### Features

* **gateway:** let owners control live mode and scope Turnkey signing per request ([#538](https://github.com/jesuisjony/whale/issues/538)) ([b3841eb](https://github.com/jesuisjony/whale/commit/b3841ebb665616df2cbe2680cf6deace7bdf3d1f))

## [0.25.4](https://github.com/jesuisjony/whale/compare/v0.25.3...v0.25.4) (2026-12-30)


### Bug Fixes

* **boot:** require provider settings only for live swaps ([#535](https://github.com/jesuisjony/whale/issues/535)) ([dbd478d](https://github.com/jesuisjony/whale/commit/dbd478db3bf222accb4f2410ed5b5b09803f8c0a))

## [0.25.3](https://github.com/jesuisjony/whale/compare/v0.25.2...v0.25.3) (2026-12-30)


### Bug Fixes

* **bridge:** list Monad USDC and test the superseded Base periphery refusal ([#532](https://github.com/jesuisjony/whale/issues/532)) ([7cf5708](https://github.com/jesuisjony/whale/commit/7cf5708e1bd6da0c696fef3bd96ca6576774e7d7))

## [0.25.2](https://github.com/jesuisjony/whale/compare/v0.25.1...v0.25.2) (2026-12-30)


### Bug Fixes

* **bridge:** restore hosted dry runs with separate databases ([#529](https://github.com/jesuisjony/whale/issues/529)) ([0e9844c](https://github.com/jesuisjony/whale/commit/0e9844c572d1d673adb279f761c62095c7da0768))
* **web:** confirm agent connections and refresh the dashboard ([#527](https://github.com/jesuisjony/whale/issues/527)) ([f6f883c](https://github.com/jesuisjony/whale/commit/f6f883c4c1e63f89c308667422e72984f553ab3a))

## [0.25.1](https://github.com/jesuisjony/whale/compare/v0.25.0...v0.25.1) (2026-12-30)


### Bug Fixes

* **balance:** restore hosted reads with verified public RPC fallback ([#524](https://github.com/jesuisjony/whale/issues/524)) ([6ffad4b](https://github.com/jesuisjony/whale/commit/6ffad4b59fc57447f643ea5ffa7148d3d90faab5))
* **bridge:** allow hosted wallets to bridge and rebalance to their own addresses ([#525](https://github.com/jesuisjony/whale/issues/525)) ([63f35bf](https://github.com/jesuisjony/whale/commit/63f35bf6e4b7f69f4d1fcdf05599f1dab7f9f432))
* **web:** serve Connect an agent logos through the gateway ([#522](https://github.com/jesuisjony/whale/issues/522)) ([d0db68c](https://github.com/jesuisjony/whale/commit/d0db68c1282fc6803f46adc1a228b763f04995c6))

## [0.25.0](https://github.com/jesuisjony/whale/compare/v0.24.1...v0.25.0) (2026-12-29)


### Features

* **bridge:** deliver destination gas and Solana assets from EVM wallets ([#517](https://github.com/jesuisjony/whale/issues/517)) ([860864f](https://github.com/jesuisjony/whale/commit/860864f0e68d601b9b11dc41fbe5c0d12dd66515))

## [0.24.1](https://github.com/jesuisjony/whale/compare/v0.24.0...v0.24.1) (2026-12-29)


### Bug Fixes

* **hosted:** allow live sends with Base, Optimism and Scroll enabled ([#515](https://github.com/jesuisjony/whale/issues/515)) ([c87fb63](https://github.com/jesuisjony/whale/commit/c87fb63a4067496e807c92adc4312cd0e25e01cd))

## [0.24.0](https://github.com/jesuisjony/whale/compare/v0.23.0...v0.24.0) (2026-12-29)


### Features

* **hosted:** gate managed sends on live delegation and reserved spend ([#511](https://github.com/jesuisjony/whale/issues/511)) ([5badb80](https://github.com/jesuisjony/whale/commit/5badb8009758ce5f94ae6c7d577c8945319bf1b8))

## [0.23.0](https://github.com/jesuisjony/whale/compare/v0.22.3...v0.23.0) (2026-12-29)


### Features

* **gateway:** expose scoped portfolio, receipt and perpetual tools over MCP ([#509](https://github.com/jesuisjony/whale/issues/509)) ([71db3dd](https://github.com/jesuisjony/whale/commit/71db3ddfa01e473bdd22620b19ea1b303fbbff96))

## [0.22.3](https://github.com/jesuisjony/whale/compare/v0.22.2...v0.22.3) (2026-12-29)


### Bug Fixes

* **executor:** retry acquireExecutorLock during rolling deploys ([#507](https://github.com/jesuisjony/whale/issues/507)) ([86543a9](https://github.com/jesuisjony/whale/commit/86543a9d55f6a50811f3d529544e7271e52eaa6a))

## [0.22.2](https://github.com/jesuisjony/whale/compare/v0.22.1...v0.22.2) (2026-12-29)


### Bug Fixes

* **dashboard:** show readable balances and include ERC-20s in readAddressBalance ([#505](https://github.com/jesuisjony/whale/issues/505)) ([0145ee3](https://github.com/jesuisjony/whale/commit/0145ee3e0a1c25b15188041ba69e95d241e8eecf))

## [0.22.1](https://github.com/jesuisjony/whale/compare/v0.22.0...v0.22.1) (2026-12-29)


### Bug Fixes

* **security:** ignore the historical Hyperliquid spotMeta fingerprint ([#494](https://github.com/jesuisjony/whale/issues/494)) ([52b9eda](https://github.com/jesuisjony/whale/commit/52b9eda04d5de756929e8afde6d49bbf9c9c02de))

## [0.22.0](https://github.com/jesuisjony/whale/compare/v0.21.0...v0.22.0) (2026-12-25)


### Features

* rehearse local transfers and check wallet backups offline ([#491](https://github.com/jesuisjony/whale/issues/491)) ([8c707ce](https://github.com/jesuisjony/whale/commit/8c707ce16174f682870d80443d817bb8eb40f5cd))

## [0.21.0](https://github.com/jesuisjony/whale/compare/v0.20.0...v0.21.0) (2026-12-24)


### Features

* add Muse and Gemini registration and guide Hermes, Bot, Dot and Duet users ([#489](https://github.com/jesuisjony/whale/issues/489)) ([ddc1f40](https://github.com/jesuisjony/whale/commit/ddc1f408d51daeeea520db98d9f0b837c2552e5d))

## [0.20.0](https://github.com/jesuisjony/whale/compare/v0.19.0...v0.20.0) (2026-12-24)


### Features

* register Whale locally with Codex, Claude Code and Cursor after MCP checks ([#487](https://github.com/jesuisjony/whale/issues/487)) ([b1ee34d](https://github.com/jesuisjony/whale/commit/b1ee34df34e631670c731b3b2d80c538a305f7ff))

## [0.19.0](https://github.com/jesuisjony/whale/compare/v0.18.0...v0.19.0) (2026-12-24)


### Features

* **web:** simplify wallet setup and daily controls with visual app and network guides ([#484](https://github.com/jesuisjony/whale/issues/484)) ([e4d87a8](https://github.com/jesuisjony/whale/commit/e4d87a82913b927cb4a3b0ced71684e2288693cf))

## [0.18.0](https://github.com/jesuisjony/whale/compare/v0.17.0...v0.18.0) (2026-12-24)


### Features

* **policy:** apply passkey-approved changes immediately and clarify setup ([#480](https://github.com/jesuisjony/whale/issues/480)) ([eb7c055](https://github.com/jesuisjony/whale/commit/eb7c05511a7a4a8af1207631a65f712e956d662e))

## [0.17.0](https://github.com/jesuisjony/whale/compare/v0.16.0...v0.17.0) (2026-12-23)


### Features

* **dashboard:** edit agent limits with passkey approval for wider access ([#470](https://github.com/jesuisjony/whale/issues/470)) ([6028a17](https://github.com/jesuisjony/whale/commit/6028a17541acb65a93938d909141e8863b94cb25))

## [0.16.0](https://github.com/jesuisjony/whale/compare/v0.15.0...v0.16.0) (2026-12-23)


### Features

* **dashboard:** show wallet access for every hosted network ([#469](https://github.com/jesuisjony/whale/issues/469)) ([fd8ae1e](https://github.com/jesuisjony/whale/commit/fd8ae1e5552de95bc8f5e467de941b2499bdf516))
* **enclave:** let pending setup use an existing account passkey ([#468](https://github.com/jesuisjony/whale/issues/468)) ([5d7128b](https://github.com/jesuisjony/whale/commit/5d7128b916fffe34cb07ed6e7e96accc1de01511))


### Bug Fixes

* **commands:** let commandDeps quote without provider keys ([#475](https://github.com/jesuisjony/whale/issues/475)) ([5125c74](https://github.com/jesuisjony/whale/commit/5125c74ea7b73572b1e4dc8bcb69d82125ff26fd))
* **oauth:** end the agent's OAuth session in revokeToken ([#476](https://github.com/jesuisjony/whale/issues/476)) ([57ec8e2](https://github.com/jesuisjony/whale/commit/57ec8e2a639852d67608ffc47a7158c6b6d878e8))
* **signer:** take the crypto-bigint and bitcoin bumps with bit_width ([#471](https://github.com/jesuisjony/whale/issues/471)) ([d9bfaf2](https://github.com/jesuisjony/whale/commit/d9bfaf2efe22ca19930e5dcddfec079e5a0f2e20))

## [0.15.0](https://github.com/jesuisjony/whale/compare/v0.14.0...v0.15.0) (2026-12-22)


### Features

* **web:** purely abstract avatar art ([#463](https://github.com/jesuisjony/whale/issues/463)) ([c3a4bb4](https://github.com/jesuisjony/whale/commit/c3a4bb4bd741b22389c2fe00d50fcaec8c449f7c)), closes [#462](https://github.com/jesuisjony/whale/issues/462)

## [0.14.0](https://github.com/jesuisjony/whale/compare/v0.13.0...v0.14.0) (2026-12-22)


### Features

* **web:** let owners choose saved dashboard avatars ([#460](https://github.com/jesuisjony/whale/issues/460)) ([ceda42c](https://github.com/jesuisjony/whale/commit/ceda42c2470b624a8f4ed415d71c7b5aabd33c9e))

## [0.13.0](https://github.com/jesuisjony/whale/compare/v0.12.0...v0.13.0) (2026-12-22)


### Features

* **web:** muted, simpler avatar art ([#457](https://github.com/jesuisjony/whale/issues/457)) ([2a9537a](https://github.com/jesuisjony/whale/commit/2a9537a1501ef04000c7383ad3a8aa0aa188af92)), closes [#456](https://github.com/jesuisjony/whale/issues/456)

## [0.12.0](https://github.com/jesuisjony/whale/compare/v0.11.0...v0.12.0) (2026-12-21)


### Features

* **web:** show stable whale avatars across the dashboard ([#449](https://github.com/jesuisjony/whale/issues/449)) ([3dc13e7](https://github.com/jesuisjony/whale/commit/3dc13e7060d7845dd41d4850f316ea5d20006470))


### Bug Fixes

* **dashboard:** guide passkey recovery and show one approval step at a time ([#447](https://github.com/jesuisjony/whale/issues/447)) ([3b01659](https://github.com/jesuisjony/whale/commit/3b01659312be4de6cbdd4840aa575e55d3a2acd1))

## [0.11.0](https://github.com/jesuisjony/whale/compare/v0.10.2...v0.11.0) (2026-12-21)


### Features

* **dashboard:** show wallet addresses, balances and next steps ([#444](https://github.com/jesuisjony/whale/issues/444)) ([de41588](https://github.com/jesuisjony/whale/commit/de41588a7f29b17eeb9df22afce6a5a731ac8463))

## [0.10.2](https://github.com/jesuisjony/whale/compare/v0.10.1...v0.10.2) (2026-12-18)


### Bug Fixes

* **site:** simplify approval previews and show a sourced wallet comparison ([#438](https://github.com/jesuisjony/whale/issues/438)) ([5917efd](https://github.com/jesuisjony/whale/commit/5917efd7d3b541f15e133290a5341751bd7d3d11))

## [0.10.1](https://github.com/jesuisjony/whale/compare/v0.10.0...v0.10.1) (2026-12-18)


### Bug Fixes

* **site:** show approval outcomes, network icons and focused comparisons ([#435](https://github.com/jesuisjony/whale/issues/435)) ([d1bdad3](https://github.com/jesuisjony/whale/commit/d1bdad351f82c287b9af331e06304bffc475e9dd))

## [0.10.0](https://github.com/jesuisjony/whale/compare/v0.9.4...v0.10.0) (2026-12-17)


### Features

* include supported networks on creation and guide agent setup ([#432](https://github.com/jesuisjony/whale/issues/432)) ([b71d6ad](https://github.com/jesuisjony/whale/commit/b71d6adb807cfa0b861bf75df9953fd716cfe929))

## [0.9.4](https://github.com/jesuisjony/whale/compare/v0.9.3...v0.9.4) (2026-12-17)


### Bug Fixes

* **site:** explain hosted previews and show one visible setup path ([#429](https://github.com/jesuisjony/whale/issues/429)) ([20d6714](https://github.com/jesuisjony/whale/commit/20d67148b9d82a5fbc4c54fefa920e6636767875))

## [0.9.3](https://github.com/jesuisjony/whale/compare/v0.9.2...v0.9.3) (2026-12-17)


### Bug Fixes

* **site:** restore wallet comparison and clarify passkey approvals ([#426](https://github.com/jesuisjony/whale/issues/426)) ([3e6316a](https://github.com/jesuisjony/whale/commit/3e6316afe6ab79d144e0d9fb8ff2b89bca564d7c))

## [0.9.2](https://github.com/jesuisjony/whale/compare/v0.9.1...v0.9.2) (2026-12-17)


### Bug Fixes

* avoid historical block dependence in unsigned devnet simulation ([#423](https://github.com/jesuisjony/whale/issues/423)) ([ec8dc3b](https://github.com/jesuisjony/whale/commit/ec8dc3b9b605efafe817175a5858a772695efa00))

## [0.9.1](https://github.com/jesuisjony/whale/compare/v0.9.0...v0.9.1) (2026-12-17)


### Bug Fixes

* refuse LI.FI swaps without atomic recipient settlement ([#417](https://github.com/jesuisjony/whale/issues/417)) ([2feaa55](https://github.com/jesuisjony/whale/commit/2feaa55effac6221be98f349d269940992f8ad1b))

## [0.9.0](https://github.com/jesuisjony/whale/compare/v0.8.1...v0.9.0) (2026-12-16)


### Features

* inspect Bitcoin output hygiene offline ([#408](https://github.com/jesuisjony/whale/issues/408)) ([2c060c9](https://github.com/jesuisjony/whale/commit/2c060c96defe185ffa8b6c5d99c2f8a942583fd7))
* isolate the hosted perp dry-run simulation ([#406](https://github.com/jesuisjony/whale/issues/406)) ([7d6adb9](https://github.com/jesuisjony/whale/commit/7d6adb9ad2e7c005f14f6841b55c326479f78b6e))


### Bug Fixes

* require independent output review inside Rust signing jobs ([#407](https://github.com/jesuisjony/whale/issues/407)) ([f7c3848](https://github.com/jesuisjony/whale/commit/f7c3848f04ad89a7473e8cdcade82a85fc019b7d))

## [0.8.1](https://github.com/jesuisjony/whale/compare/v0.8.0...v0.8.1) (2026-12-16)


### Bug Fixes

* refuse unsettled leverage batches before requesting signatures ([#401](https://github.com/jesuisjony/whale/issues/401)) ([f82249f](https://github.com/jesuisjony/whale/commit/f82249f0d693c444cf07b4546c1fde5c61ddad18))
* reject incomplete live gate review records ([#402](https://github.com/jesuisjony/whale/issues/402)) ([db74c00](https://github.com/jesuisjony/whale/commit/db74c006e914b45cbabc7602b15fccc9555c8bd0))
* require independent LI.FI output floors at signing ([#399](https://github.com/jesuisjony/whale/issues/399)) ([e328715](https://github.com/jesuisjony/whale/commit/e328715b91709dfec5bae4a9dc946f6e5fa4190b))
* **web:** filter retired Blast from stale onboarding data ([#404](https://github.com/jesuisjony/whale/issues/404)) ([117e8de](https://github.com/jesuisjony/whale/commit/117e8de41e98a7e21199d0bcc3601bb8f5549525))

## [0.8.0](https://github.com/jesuisjony/whale/compare/v0.7.0...v0.8.0) (2026-12-16)


### Features

* **web:** choose manual, partial or full approvals within wallet limits ([#377](https://github.com/jesuisjony/whale/issues/377)) ([e59efbf](https://github.com/jesuisjony/whale/commit/e59efbfe8959281c14252fa0df4ea7a5020b4521))

## [0.7.0](https://github.com/jesuisjony/whale/compare/v0.6.0...v0.7.0) (2026-12-16)


### Features

* **gateway:** verify owner transfers and require approval for external sends ([#389](https://github.com/jesuisjony/whale/issues/389)) ([739ed96](https://github.com/jesuisjony/whale/commit/739ed960f658abd35ecedc9aab59c6215d9c9c53))

## [0.6.0](https://github.com/jesuisjony/whale/compare/v0.5.0...v0.6.0) (2026-12-16)


### Features

* **web:** streamline agent pairing and surface pending approvals ([#387](https://github.com/jesuisjony/whale/issues/387)) ([5da882a](https://github.com/jesuisjony/whale/commit/5da882ad36d9834363e51e4c817fdc228d581636))

## [0.5.0](https://github.com/jesuisjony/whale/compare/v0.4.0...v0.5.0) (2026-12-16)


### Features

* **web:** guide wallet setup with Whale design and service feedback ([#375](https://github.com/jesuisjony/whale/issues/375)) ([a365bb6](https://github.com/jesuisjony/whale/commit/a365bb6ceb9d523e145930edd2fafcc8375d031c))

## [0.4.0](https://github.com/jesuisjony/whale/compare/v0.3.0...v0.4.0) (2026-12-16)


### Features

* animate a whale breaching on the landing page ([#347](https://github.com/jesuisjony/whale/issues/347)) ([1eac413](https://github.com/jesuisjony/whale/commit/1eac4135d032196d685796e884040812a2831446))
* independently review decoded LI.FI returns in both policy engines ([#355](https://github.com/jesuisjony/whale/issues/355)) ([6886568](https://github.com/jesuisjony/whale/commit/68865683e4c1f036c9bdf9ea78f066b12a25a1d0))
* preflight hosted perpetual orders offline ([#354](https://github.com/jesuisjony/whale/issues/354)) ([af000bf](https://github.com/jesuisjony/whale/commit/af000bf44d6e29126effcce22eec7a56446aa006))
* prepare versioned releases with Release Please ([#346](https://github.com/jesuisjony/whale/issues/346)) ([11ab8b5](https://github.com/jesuisjony/whale/commit/11ab8b5b01dec78ecf28a9955b891e71cfdfb69b))
* review HyperCore batches against a locked ledger before an order debit ([#356](https://github.com/jesuisjony/whale/issues/356)) ([dd0ac50](https://github.com/jesuisjony/whale/commit/dd0ac50b9013f59163a2667de3afb39811abd1df))
* **site:** guide hosted setup by agent and preserve local options ([#371](https://github.com/jesuisjony/whale/issues/371)) ([3b420a4](https://github.com/jesuisjony/whale/commit/3b420a43be8c829af29b90b3534f0706e39a1552))
* **web:** create the first wallet during agent pairing ([#372](https://github.com/jesuisjony/whale/issues/372)) ([2456cbb](https://github.com/jesuisjony/whale/commit/2456cbbfd3a5851b0a8f7c28730262691d507db5))


### Bug Fixes

* **deps:** resolve semver advisory in Fastify ([#379](https://github.com/jesuisjony/whale/issues/379)) ([18446b5](https://github.com/jesuisjony/whale/commit/18446b570e3674895f14b64d4deba5db24077d4d))
* refuse enabled rollups missing data fee coverage ([#352](https://github.com/jesuisjony/whale/issues/352)) ([4d7302d](https://github.com/jesuisjony/whale/commit/4d7302df10ea7b32ab9a2c65e70444934b5c8ecf))
* retire Blast from the active network list ([#349](https://github.com/jesuisjony/whale/issues/349)) ([fa7fb2c](https://github.com/jesuisjony/whale/commit/fa7fb2ce38b479b86456de3df70c150d27e50976))
* synchronize host plugin versions in generated releases ([#359](https://github.com/jesuisjony/whale/issues/359)) ([fd8f28a](https://github.com/jesuisjony/whale/commit/fd8f28a4bbec1c117b629f0f24039e83d9acd712))

## [0.3.0](https://github.com/jesuisjony/whale/compare/v0.2.0...v0.3.0) (2026-12-16)


### Features

* **site:** guide hosted setup by agent and preserve local options ([#371](https://github.com/jesuisjony/whale/issues/371)) ([3b420a4](https://github.com/jesuisjony/whale/commit/3b420a43be8c829af29b90b3534f0706e39a1552))


### Bug Fixes

* **deps:** resolve semver advisory in Fastify ([#379](https://github.com/jesuisjony/whale/issues/379)) ([18446b5](https://github.com/jesuisjony/whale/commit/18446b570e3674895f14b64d4deba5db24077d4d))

## [0.2.0](https://github.com/jesuisjony/whale/compare/v0.1.0...v0.2.0) (2026-12-15)


### Features

* animate a whale breaching on the landing page ([#347](https://github.com/jesuisjony/whale/issues/347)) ([1eac413](https://github.com/jesuisjony/whale/commit/1eac4135d032196d685796e884040812a2831446))
* independently review decoded LI.FI returns in both policy engines ([#355](https://github.com/jesuisjony/whale/issues/355)) ([6886568](https://github.com/jesuisjony/whale/commit/68865683e4c1f036c9bdf9ea78f066b12a25a1d0))
* preflight hosted perpetual orders offline ([#354](https://github.com/jesuisjony/whale/issues/354)) ([af000bf](https://github.com/jesuisjony/whale/commit/af000bf44d6e29126effcce22eec7a56446aa006))
* prepare versioned releases with Release Please ([#346](https://github.com/jesuisjony/whale/issues/346)) ([11ab8b5](https://github.com/jesuisjony/whale/commit/11ab8b5b01dec78ecf28a9955b891e71cfdfb69b))
* review HyperCore batches against a locked ledger before an order debit ([#356](https://github.com/jesuisjony/whale/issues/356)) ([dd0ac50](https://github.com/jesuisjony/whale/commit/dd0ac50b9013f59163a2667de3afb39811abd1df))


### Bug Fixes

* refuse enabled rollups missing data fee coverage ([#352](https://github.com/jesuisjony/whale/issues/352)) ([4d7302d](https://github.com/jesuisjony/whale/commit/4d7302df10ea7b32ab9a2c65e70444934b5c8ecf))
* retire Blast from the active network list ([#349](https://github.com/jesuisjony/whale/issues/349)) ([fa7fb2c](https://github.com/jesuisjony/whale/commit/fa7fb2ce38b479b86456de3df70c150d27e50976))
* synchronize host plugin versions in generated releases ([#359](https://github.com/jesuisjony/whale/issues/359)) ([fd8f28a](https://github.com/jesuisjony/whale/commit/fd8f28a4bbec1c117b629f0f24039e83d9acd712))

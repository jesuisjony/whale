import assert from "node:assert/strict";
import test from "node:test";
import { newApiKey } from "../src/gateway/agents.js";
import { changeDirection, DEFAULT_POLICY, effectiveLimits, HOSTED_CHAINS, limitsWithin, lowerLimits, walletPolicySchema, WIDEN_IN_DASHBOARD, type WalletPolicy } from "../src/gateway/policy.js";

const EVM = "0x1111111111111111111111111111111111111111";

function policy(overrides: Partial<WalletPolicy> = {}): WalletPolicy {
  return { ...DEFAULT_POLICY, ...overrides };
}

test("the default policy includes every hosted network and excludes retired and local-only chains", () => {
  assert.deepEqual(walletPolicySchema.parse(DEFAULT_POLICY), DEFAULT_POLICY);
  assert.deepEqual(DEFAULT_POLICY.chains, HOSTED_CHAINS);
  assert.deepEqual([...HOSTED_CHAINS].sort(), ["arbitrum", "base", "bnb", "ethereum", "hyperevm", "linea", "monad", "optimism", "polygon", "robinhood", "scroll", "solana"]);
  assert.equal(HOSTED_CHAINS.includes("blast"), false);
  assert.equal(HOSTED_CHAINS.includes("hypercore"), false);
  assert.equal(HOSTED_CHAINS.includes("zksync"), false);
});

test("a policy refuses unknown chains, repeats, a daily cap under the per-tx cap, extra keys, and bad addresses", () => {
  const bad = [
    policy({ chains: ["base", "dogechain"] }),
    policy({ chains: ["blast"] }),
    policy({ chains: ["base", "base"] }),
    policy({ maxTxUsd: 200, dailyUsd: 100 }),
    { ...policy(), unexpected: true },
    policy({ destinations: [{ family: "evm", address: "0x1234", label: "x" }] }),
    policy({ destinations: [{ family: "solana", address: EVM, label: "x" }] }),
    policy({ destinations: [{ family: "evm", address: EVM, label: "a" }, { family: "evm", address: EVM.toUpperCase().replace("0X", "0x"), label: "b" }] }),
    policy({ maxSlippageBps: 5_000 }),
  ];
  for (const candidate of bad) assert.equal(walletPolicySchema.safeParse(candidate).success, false, JSON.stringify(candidate));
});

test("any loosening is a widening, and only tightening is a narrowing", () => {
  const base = policy({ chains: ["base", "arbitrum", "solana"], approvalAboveUsd: 25, destinations: [{ family: "evm", address: EVM, label: "cold" }], tokenAllowlist: [{ chain: "base", address: EVM }] });
  assert.equal(changeDirection(base, base), "same");
  const widened: Partial<WalletPolicy>[] = [
    { chains: [...base.chains, "optimism"] },
    { actions: ["swap", "transfer"] },
    { maxTxUsd: 60 },
    { dailyUsd: 101 },
    { approvalAboveUsd: null },
    { approvalAboveUsd: 30 },
    { maxSlippageBps: 101 },
    { destinations: [...base.destinations, { family: "evm", address: "0x2222222222222222222222222222222222222222", label: "new" }] },
    { tokenAllowlist: null },
    { tokenAllowlist: [{ chain: "solana", address: "Sa11111111111111111111111111111111111111112" }] },
    { maxTxUsd: 10, chains: [...base.chains, "optimism"] },
  ];
  for (const change of widened) assert.equal(changeDirection(base, { ...base, ...change }), "widen", JSON.stringify(change));
  const narrowed: Partial<WalletPolicy>[] = [{ chains: ["base"] }, { maxTxUsd: 10 }, { dailyUsd: 50 }, { approvalAboveUsd: 5 }, { destinations: [] }, { tokenAllowlist: [] }];
  for (const change of narrowed) assert.equal(changeDirection(base, { ...base, ...change }), "narrow", JSON.stringify(change));
  assert.equal(changeDirection(policy({ approvalAboveUsd: null }), policy({ approvalAboveUsd: 10 })), "narrow");
  assert.equal(changeDirection(policy({ tokenAllowlist: null }), policy({ tokenAllowlist: [] })), "narrow");
  const lower = "Sa11111111111111111111111111111111111111112";
  const upper = "SA11111111111111111111111111111111111111112";
  assert.equal(
    changeDirection(policy({ tokenAllowlist: [{ chain: "solana", address: lower }] }), policy({ tokenAllowlist: [{ chain: "solana", address: upper }] })),
    "widen",
    "a case-only Solana mint substitution changes the allowed asset",
  );
  assert.equal(
    changeDirection(policy({ tokenAllowlist: [{ chain: "base", address: EVM }] }), policy({ tokenAllowlist: [{ chain: "base", address: EVM.toUpperCase().replace("0X", "0x") }] })),
    "same",
  );
});

test("agent limits must sit inside the wallet policy, and the effective limit is the intersection", () => {
  const wallet = policy({ chains: ["base", "arbitrum", "solana"] });
  const limits = { chains: ["base"], actions: ["swap" as const], maxTxUsd: 20, dailyUsd: 40 };
  assert.equal(limitsWithin(limits, wallet), null);
  assert.match(limitsWithin({ ...limits, chains: ["optimism"] }, wallet) ?? "", /chain/);
  assert.match(limitsWithin({ ...limits, actions: ["transfer"] }, wallet) ?? "", /action/);
  assert.match(limitsWithin({ ...limits, maxTxUsd: 51 }, wallet) ?? "", /maxTxUsd/);
  assert.match(limitsWithin({ ...limits, dailyUsd: 101 }, wallet) ?? "", /dailyUsd/);
  assert.deepEqual(effectiveLimits(limits, policy({ chains: ["solana"], maxTxUsd: 5, dailyUsd: 10 })), { chains: [], actions: ["swap"], maxTxUsd: 5, dailyUsd: 10 });
});

test("API keys carry a public id and a 256-bit secret", () => {
  const first = newApiKey();
  const second = newApiKey();
  assert.match(first.key, /^whale_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first.secret, second.secret);
  assert.equal(Buffer.from(first.secret, "base64url").byteLength, 32);
});

test("Solana destinations that differ only in case are distinct, and EVM ones are the same", () => {
  const lower = "Sa11111111111111111111111111111111111111112";
  const upper = "SA11111111111111111111111111111111111111112";
  const solana = policy({ destinations: [{ family: "solana", address: lower, label: "a" }, { family: "solana", address: upper, label: "b" }] });
  assert.equal(walletPolicySchema.safeParse(solana).success, true);
  const evm = policy({ destinations: [{ family: "evm", address: EVM.replace("0x1", "0xA"), label: "a" }, { family: "evm", address: EVM.replace("0x1", "0xa"), label: "b" }] });
  assert.equal(walletPolicySchema.safeParse(evm).success, false);
});

test("lowerLimits only lowers or keeps caps, and refuses raises, wallet-cap breaches, inversions, and empty updates", () => {
  const wallet = policy({ maxTxUsd: 50, dailyUsd: 100 });
  const current = { chains: ["base"], actions: ["swap" as const], maxTxUsd: 20, dailyUsd: 40 };

  assert.deepEqual(lowerLimits(current, wallet, { maxTxUsd: 10 }), { ok: true, limits: { ...current, maxTxUsd: 10, dailyUsd: 40 }, changed: true });
  assert.deepEqual(lowerLimits(current, wallet, { dailyUsd: 30 }), { ok: true, limits: { ...current, maxTxUsd: 20, dailyUsd: 30 }, changed: true });
  assert.deepEqual(lowerLimits(current, wallet, { maxTxUsd: 10, dailyUsd: 25 }), { ok: true, limits: { ...current, maxTxUsd: 10, dailyUsd: 25 }, changed: true });
  assert.deepEqual(lowerLimits(current, wallet, { maxTxUsd: 20, dailyUsd: 40 }), { ok: true, limits: current, changed: false });
  assert.deepEqual(lowerLimits(current, wallet, { maxTxUsd: 20 }), { ok: true, limits: current, changed: false });

  const empty = lowerLimits(current, wallet, {});
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.match(empty.error, /at least one of maxTxUsd or dailyUsd/);

  assert.match(WIDEN_IN_DASHBOARD, /dashboard.*owner’s passkey.*apply immediately/i);
  assert.doesNotMatch(WIDEN_IN_DASHBOARD, /wait|delay|24.hour/i);
  const raiseMaxTx = lowerLimits(current, wallet, { maxTxUsd: 25 });
  assert.equal(raiseMaxTx.ok, false);
  if (!raiseMaxTx.ok) assert.equal(raiseMaxTx.error, `maxTxUsd cannot be raised here. ${WIDEN_IN_DASHBOARD}`);

  const raiseDaily = lowerLimits(current, wallet, { dailyUsd: 50 });
  assert.equal(raiseDaily.ok, false);
  if (!raiseDaily.ok) assert.equal(raiseDaily.error, `dailyUsd cannot be raised here. ${WIDEN_IN_DASHBOARD}`);

  const aboveWalletMaxTx = lowerLimits(current, wallet, { maxTxUsd: 60 });
  assert.equal(aboveWalletMaxTx.ok, false);
  if (!aboveWalletMaxTx.ok) assert.equal(aboveWalletMaxTx.error, `maxTxUsd is above the wallet's cap. ${WIDEN_IN_DASHBOARD}`);

  const aboveWalletDaily = lowerLimits(current, wallet, { dailyUsd: 120 });
  assert.equal(aboveWalletDaily.ok, false);
  if (!aboveWalletDaily.ok) assert.equal(aboveWalletDaily.error, `dailyUsd is above the wallet's cap. ${WIDEN_IN_DASHBOARD}`);

  const narrowed = policy({ maxTxUsd: 15, dailyUsd: 30 });
  const aboveNarrowedMaxTx = lowerLimits(current, narrowed, { maxTxUsd: 18 });
  assert.equal(aboveNarrowedMaxTx.ok, false);
  if (!aboveNarrowedMaxTx.ok) assert.equal(aboveNarrowedMaxTx.error, `maxTxUsd is above the wallet's cap. ${WIDEN_IN_DASHBOARD}`);

  const aboveNarrowedDaily = lowerLimits(current, narrowed, { dailyUsd: 35 });
  assert.equal(aboveNarrowedDaily.ok, false);
  if (!aboveNarrowedDaily.ok) assert.equal(aboveNarrowedDaily.error, `dailyUsd is above the wallet's cap. ${WIDEN_IN_DASHBOARD}`);

  assert.deepEqual(lowerLimits(current, narrowed, { maxTxUsd: 10 }), { ok: true, limits: { ...current, maxTxUsd: 10, dailyUsd: 40 }, changed: true });
  assert.deepEqual(lowerLimits(current, narrowed, { dailyUsd: 18 }), { ok: true, limits: { ...current, maxTxUsd: 18, dailyUsd: 18 }, changed: true });

  const inverted = lowerLimits(current, wallet, { dailyUsd: 15 });
  assert.equal(inverted.ok, false);
  if (!inverted.ok) assert.equal(inverted.error, "dailyUsd must be at least maxTxUsd");

  const invertedBoth = lowerLimits(current, wallet, { maxTxUsd: 15, dailyUsd: 10 });
  assert.equal(invertedBoth.ok, false);
  if (!invertedBoth.ok) assert.equal(invertedBoth.error, "dailyUsd must be at least maxTxUsd");
});

test("manual approval is the tightest policy and never zeroes spending caps", () => {
  const manual = walletPolicySchema.parse(policy({ approvalAboveUsd: 0 }));
  for (const value of [null, 0.01, 10]) {
    const other = policy({ approvalAboveUsd: value });
    assert.equal(changeDirection(other, manual), "narrow");
    assert.equal(changeDirection(manual, other), "widen");
  }
  for (const bad of [{ maxTxUsd: 0 }, { dailyUsd: 0 }, { approvalAboveUsd: -1 }]) {
    assert.equal(walletPolicySchema.safeParse({ ...manual, ...bad }).success, false);
  }
});

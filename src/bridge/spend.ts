import type { SpendJournal } from "../spend.js";
import type { BridgeSpend } from "./execute.js";

export const BRIDGE_SCOPE = "bridge";

export function bridgeSpend(journal: SpendJournal, dailyBridgeUsdCap: number | null, chainKey?: string): BridgeSpend {
  const scope = { strategyId: BRIDGE_SCOPE, capUsd: dailyBridgeUsdCap ?? Number.POSITIVE_INFINITY };
  return {
    reserve: (key, usd) => journal.reserve(key, usd, scope, chainKey),
    release: (key) => journal.release(key),
    commit: (key) => journal.commit(key),
    record: (key, tx) => journal.record(key, tx),
  };
}

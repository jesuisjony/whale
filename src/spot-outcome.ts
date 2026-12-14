import type { TxRecord } from "./domain.js";
import { BroadcastError } from "./executor.js";
import type { VerifyTxRequest, VerifyTxResult } from "./verify-tx/types.js";

type SpotId = { chainKey: string; tx: string };
export type SpotOutcome = SpotId & (
  | { state: "held" | "submitted" | "reverted" | "delayed" }
  | { state: "confirmed"; delta: Pick<VerifyTxResult, "nativeChange" | "tokenChanges"> }
);

export function verifiedOutcome({ chainKey, tx, status, nativeChange, tokenChanges }: VerifyTxResult): SpotOutcome {
  if (status === "confirmed") return { chainKey, tx, state: "confirmed", delta: { nativeChange, tokenChanges } };
  return { chainKey, tx, state: status === "failed" ? "reverted" : "delayed" };
}

export async function spotOutcome(record: TxRecord, verify: (request: VerifyTxRequest) => Promise<{ outcome: SpotOutcome }>): Promise<SpotOutcome> {
  const id = { chainKey: record.chainKey, tx: record.txHash };
  switch (record.outcome) {
    case "signed": return { ...id, state: "held" };
    case "pending": return { ...id, state: "submitted" };
    case "expired": return { ...id, state: "delayed" };
    case "reverted": return { ...id, state: "reverted" };
    case "landed":
      try {
        return (await verify({ ...id, address: record.from })).outcome;
      } catch {
        return { ...id, state: "delayed" };
      }
  }
}

export function delayed(record: TxRecord): SpotOutcome {
  return { state: "delayed", chainKey: record.chainKey, tx: record.txHash };
}

export class DelayedTransfer extends BroadcastError {
  readonly outcome: SpotOutcome;

  constructor(error: Error, record: TxRecord) {
    super(error.message, true);
    this.outcome = delayed(record);
  }
}

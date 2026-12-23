import { ApiError, describe } from "./api.js";

export type EnclaveOutcome = "created" | "in_progress" | "conflict" | "attempt_dropped" | "step_up" | "busy" | "failed";

const OUTCOMES: Record<string, EnclaveOutcome> = {
  "409 enclave_exists": "created",
  "409 enclave_in_progress": "in_progress",
  "409 enclave_conflict": "conflict",
  "502 turnkey_refused": "attempt_dropped",
  "503 turnkey_unreachable": "attempt_dropped",
  "428 step_up_required": "step_up",
  "429 rate_limit": "busy",
};

export function enclaveOutcome(status: number, code: string): EnclaveOutcome {
  return OUTCOMES[`${status} ${code}`] ?? "failed";
}

export function pollDelayMs(attempt: number): number {
  return Math.min(2_000 * 2 ** attempt, 10_000);
}

export function setupError(error: unknown, mode: "existing" | "new"): string {
  if (error instanceof DOMException) {
    if (error.name === "InvalidStateError") return "This device already has a passkey for your account. Choose Continue with your passkey.";
    if (mode === "existing" && error.name === "NotAllowedError") return "No matching passkey was available on this device, or the prompt was dismissed. Try again, create a new passkey or finish setup later.";
  }
  if (error instanceof ApiError && enclaveOutcome(error.status, error.code) === "attempt_dropped") {
    return mode === "existing"
      ? "Turnkey did not create the enclave. Your passkey is still available. Try again."
      : "Turnkey did not create the enclave, so Whale removed the passkey from this attempt. Your device may still list that passkey, but it is no longer used. Try again to create a new one.";
  }
  return describe(error);
}

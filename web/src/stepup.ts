import { api } from "./api.js";
import { getAssertion, type RequestOptions } from "./webauthn.js";

// The gateway binds the challenge to this exact action, so the object here must be the one the next request carries.
export async function stepUp(action: Record<string, unknown>) {
  const options = await api<RequestOptions>("/api/passkeys/step-up", { method: "POST", body: { action } });
  if (action.kind === "enclave.create") {
    const selected = options.allowCredentials.find((key) => key.id === action.credentialId);
    if (!selected) throw new Error("This passkey is no longer available. Reload to choose another.");
    return getAssertion({ ...options, allowCredentials: [selected] });
  }
  return getAssertion(options);
}

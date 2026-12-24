import { useState } from "react";
import { ApiError, describe } from "../api.js";
import { passkeySignIn } from "../passkey-signin.js";

const CLOSED = "This account is closed.";
const ERRORS: Record<string, string> = {
  expired: "The sign-in took too long. Try again.",
  denied: "Google sign-in was cancelled.",
  state: "The sign-in could not be verified. Try again from this page.",
  closed: CLOSED,
  signin_failed: "Google sign-in failed. Try again.",
};

function googleStart(returnTo: string): string {
  return `/auth/google/start?return_to=${encodeURIComponent(returnTo)}`;
}

function passkeyError(error: unknown): string {
  if (error instanceof ApiError && error.code === "passkey_rejected") return "That passkey is not on a Whale account. Sign in with Google, then add it in Settings.";
  if (error instanceof ApiError && error.code === "closed") return CLOSED;
  return describe(error);
}

export function Login({ error, returnTo }: { error: string | null; returnTo: string }) {
  return (
    <div className="card stack login">
      <img className="whale-art" alt="" src="/assets/whale.png" />
      <h1>Sign in to Whale</h1>
      <p className="muted">Use your device’s fingerprint, face scan or PIN.</p>
      <SignInOptions returnTo={returnTo} error={error} />
    </div>
  );
}

export function SignInOptions({ returnTo, error }: { returnTo: string; error?: string | null }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(error ? (ERRORS[error] ?? "Sign-in failed.") : null);

  const withPasskey = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await passkeySignIn();
      window.location.reload();
    } catch (caught) {
      setFailure(passkeyError(caught));
      setBusy(false);
    }
  };

  return (
    <>
      {failure ? <p className="error" role="alert">{failure}</p> : null}
      <button type="button" className="primary block" disabled={busy} onClick={() => void withPasskey()}>
        {busy ? "Waiting for your passkey…" : "Continue with passkey"}
      </button>
      <a className="button block" href={googleStart(returnTo)}>
        Continue with Google
      </a>
      <p className="muted">First time? Google creates the account, then you add a passkey.</p>
    </>
  );
}

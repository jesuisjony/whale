import { SetupAvailable, SetupNotice } from "../setup.js";
import { useContext, useEffect, useState } from "react";
import { api, ApiError, describe, type Wallet } from "../api.js";
import { authorizeDelegate } from "../enclave-delegation.js";
import { enclaveOutcome, pollDelayMs } from "../enclave-outcome.js";
import { stepUp } from "../stepup.js";
import { addDelegate, addOwnerPasskeys, addPolicies, deletePolicies } from "../turnkey.js";
import { createPasskey, type CreationOptions } from "../webauthn.js";

// Two passkey moments. First the passkey becomes the only owner of a new Turnkey enclave. Then the same passkey adds
// Whale's limited key and its policies; Whale checks Turnkey before it marks the wallet active.
export function EnclaveSetup({ wallet, onDone, connection }: {
  wallet: Wallet;
  onDone: () => void | Promise<void>;
  connection?: { back: () => void; skip: () => void; deny: () => void };
}) {
  const ready = useContext(SetupAvailable);
  const [step, setStep] = useState<"passkey" | "delegate">(wallet.addresses.length > 0 ? "delegate" : "passkey");
  const [label, setLabel] = useState("This device");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const created = () => {
    setPolling(false);
    setStep("delegate");
    return onDone();
  };

  const settle = (caught: unknown) => {
    const outcome = caught instanceof ApiError ? enclaveOutcome(caught.status, caught.code) : "failed";
    if (outcome === "created") return created();
    if (outcome === "in_progress") return setPolling(true);
    if (outcome === "conflict") return setConflict(true);
    if (outcome === "attempt_dropped") return setError("Turnkey did not create the enclave, so Whale removed the passkey from this attempt. Your device may still list that passkey, but it is no longer used. Try again to create a new one.");
    setError(describe(caught));
  };

  useEffect(() => {
    if (!polling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = (attempt: number) => {
      timer = setTimeout(() => {
        api(`/api/wallets/${wallet.id}/enclave/options`, { method: "POST", body: {} }).then(
          () => {
            if (stopped) return;
            setPolling(false);
            setNotice("The earlier attempt did not finish, and Whale released it. Create the passkey again.");
          },
          (caught: unknown) => {
            if (stopped) return;
            const outcome = caught instanceof ApiError ? enclaveOutcome(caught.status, caught.code) : "busy";
            if (outcome === "in_progress" || outcome === "busy") return poll(attempt + 1);
            setPolling(false);
            settle(caught);
          },
        );
      }, pollDelayMs(attempt));
    };
    poll(0);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [polling, wallet.id]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (caught) {
      setError(describe(caught));
    } finally {
      setBusy(false);
      setStatus(null);
    }
  };

  const createEnclave = () =>
    run(async () => {
      setNotice(null);
      try {
        setStatus("Waiting for your passkey…");
        const options = await api<CreationOptions>(`/api/wallets/${wallet.id}/enclave/options`, { method: "POST", body: {} });
        const credential = await createPasskey(options);
        setStatus("Securing your wallet…");
        const body = { credential, label };
        await api(`/api/wallets/${wallet.id}/enclave`, { method: "POST", body }).catch(async (caught: unknown) => {
          if (!(caught instanceof ApiError) || enclaveOutcome(caught.status, caught.code) !== "step_up") throw caught;
          setStatus("Approve the new passkey with one you already have…");
          const assertion = await stepUp({ kind: "passkey.add", credentialId: credential.id });
          setStatus("Creating your enclave…");
          return api(`/api/wallets/${wallet.id}/enclave`, { method: "POST", body: { ...body, assertion } });
        });
        await created();
      } catch (caught) {
        await settle(caught);
      }
    });

  const delegate = () =>
    run(async () => {
      await authorizeDelegate({ api, addDelegate, deletePolicies, addPolicies, addOwnerPasskeys }, wallet.id, setStatus);
      await onDone();
    });

  return (
    <div className={connection ? "stack" : "card setup stack"} aria-busy={busy || polling}>
      {!connection && <div className="progress">
        <span className="done">✓ Account</span><span aria-current={step === "passkey" ? "step" : undefined}>{step === "delegate" ? "✓" : "2"} Passkey</span>
        <span aria-current={step === "delegate" ? "step" : undefined}>3 Permissions</span>
      </div>}
      <h2 aria-live="polite">{step === "passkey" ? "Secure your wallet" : "Review Whale’s access"}</h2>
      <div key={step} className="step stack">
        <p className="muted">{step === "passkey" ? "Use your fingerprint, face scan or device PIN to create a passkey. You’ll review permissions next." : "Your passkey is ready. Approve a limited signing key for approved swap routes. Transfers out are blocked. Whale enforces daily limits."}</p>
        <SetupNotice />
        {ready && (step === "passkey" ? <>
          <p>This wallet needs its own passkey. If you already have an account passkey, create this one on another device or security key, then approve it with your existing passkey.</p>
          <label>Passkey name<input value={label} maxLength={64} onChange={(event) => setLabel(event.target.value)} /></label>
          <p>Only your passkey controls this wallet. Whale can’t recover it. Add a backup passkey after setup.</p>
          <button className="primary" disabled={busy || polling || conflict || !label.trim()} onClick={() => void createEnclave()}>
            {busy || polling ? "Setting up…" : "Create passkey →"}
          </button>
        </> : <button className="primary" disabled={busy} onClick={() => void delegate()}>
          {busy ? "Checking permissions…" : "Approve limited access →"}
        </button>)}
      </div>
      {polling ? <p className="muted">Turnkey is still creating your enclave. This page checks again every few seconds.</p> : null}
      {conflict ? <p className="error">Whale could not tell which Turnkey enclave belongs to this wallet. Contact support, and do not try again.</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {status ? <p role="status" className="muted">{status}</p> : null}
      {error ? <p role="alert" className="error">{error === "enclave unavailable" ? "Wallet setup is unavailable. Please try again later." : error}</p> : null}
      {connection && (
        <div className="row">
          <button disabled={busy} onClick={connection.back}>Back</button>
          <button disabled={busy} onClick={connection.skip}>Finish setup later</button>
          <button disabled={busy} onClick={connection.deny}>Deny</button>
        </div>
      )}
    </div>
  );
}

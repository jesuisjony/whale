import { AgentMark } from "../components/Connectors.js";
import { useState, type FormEvent } from "react";
import { api, ApiError, describe } from "../api.js";
import { notifyAgentConnected } from "../agent-channel.js";
import { AgentConsent, type Consent } from "../components/AgentConsent.js";
import { Icon } from "../components/Icon.js";

type DeviceRequest = { client: string; deviceName: string; requesterIp: string; createdAt: string; expiresAt: string };
type Step = { kind: "enter" } | { kind: "review"; code: string; request: DeviceRequest } | { kind: "connected" } | { kind: "denied" };

const NOT_FOUND = "No pending sign-in has that code. It may have expired or been answered. Start sign-in again to get a new code.";

// RFC 8628's verification page. The code arrives typed by the owner or prefilled from the CLI's link, and the owner
// sees where the request came from before choosing a wallet and limits.
export function Device({ initialCode }: { initialCode: string }) {
  const [code, setCode] = useState(initialCode);
  const [step, setStep] = useState<Step>({ kind: "enter" });
  const [error, setError] = useState<string | null>(null);

  const lookUp = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      setStep({ kind: "review", code, request: await api<DeviceRequest>(`/api/device/${encodeURIComponent(code.trim())}`) });
    } catch (caught) {
      setError(caught instanceof ApiError && caught.status === 404 ? NOT_FOUND : describe(caught));
    }
  };
  const answered = step.kind === "review" ? encodeURIComponent(step.code.trim()) : "";
  const approve = async (consent: Consent) => {
    await api(`/api/device/${answered}/approve`, { method: "POST", body: consent });
    setStep({ kind: "connected" });
    notifyAgentConnected();
  };
  const deny = async () => {
    await api(`/api/device/${answered}/deny`, { method: "POST", body: {} });
    setStep({ kind: "denied" });
  };

  if (step.kind === "denied") return <p className="card">Connection denied. No access was granted.</p>;
  if (step.kind === "connected") {
    return (
      <div className="card stack">
        <h1><Icon name="check" /> Agent connected</h1>
        <p>You can close this tab and return to your agent or app.</p>
        <a className="button primary" href="/wallets">Open wallet dashboard</a>
      </div>
    );
  }
  if (step.kind === "review") {
    const { request } = step;
    return (
      <div className="card stack">
        <h1><AgentMark name={request.client} /> Sign in {request.client} on {request.deviceName}</h1>
        <p className="mono">
          {request.client} on {request.deviceName} · {request.requesterIp} · started {new Date(request.createdAt).toLocaleTimeString()}
        </p>
        <p className="notice">Allow this only if you started this sign-in yourself and your agent or app showed you this code. Whale never asks for a code by email or chat.</p>
        <AgentConsent defaultName={request.deviceName} returnTo={`/device?code=${encodeURIComponent(step.code)}`} retry="start sign-in again" onAllow={approve} onDeny={deny} />
      </div>
    );
  }
  return (
    <form className="card stack" onSubmit={(event) => void lookUp(event)}>
      <h1>Enter your sign-in code</h1>
      <p>Use the code your agent or app showed you when you started sign-in. It expires in 10 minutes.</p>
      <input className="mono" value={code} maxLength={16} autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="WDJB-MJHT" aria-label="Code" onChange={(event) => setCode(event.target.value)} />
      <button className="primary" type="submit">
        Continue
      </button>
      <p className="muted">Only enter a code you started yourself. Whale never asks for it by email or chat.</p>
      {error ? <p className="error">{error}</p> : null}
    </form>
  );
}

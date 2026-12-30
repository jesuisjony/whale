import { AgentMark } from "../components/Connectors.js";
import { useEffect, useState } from "react";
import { api, ApiError } from "../api.js";
import { notifyAgentConnected } from "../agent-channel.js";
import { AgentConsent, type Consent } from "../components/AgentConsent.js";
import { Icon } from "../components/Icon.js";

const EXPIRED = "This connection request expired or was already answered. Start again from your app.";

type Request = { client: { name: string; id: string; redirectHost: string; localhost: boolean } };

// The MCP spec asks the server to show the client and get consent before any third-party sign-in, so this page names
// the client first and offers Google only after that.
export function Connect({ requestId }: { requestId: string }) {
  const [request, setRequest] = useState<Request | null>(null);
  const [connected, setConnected] = useState<{ name: string; redirect: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Request>(`/oauth/requests/${encodeURIComponent(requestId)}`)
      .then(setRequest)
      .catch(() => setError(EXPIRED));
  }, [requestId]);

  useEffect(() => {
    if (!connected) return;
    const timer = window.setTimeout(() => window.location.assign(connected.redirect), 2000);
    return () => window.clearTimeout(timer);
  }, [connected]);

  const approve = async (consent: Consent) => {
    const { redirect } = await api<{ redirect: string }>(`/api/oauth/requests/${encodeURIComponent(requestId)}/approve`, { method: "POST", body: consent });
    setConnected({ name: consent.name.trim(), redirect });
    notifyAgentConnected();
  };
  const deny = async () => {
    try {
      const { redirect } = await api<{ redirect: string }>(`/api/oauth/requests/${encodeURIComponent(requestId)}/deny`, { method: "POST", body: {} });
      window.location.assign(redirect);
    } catch (caught) {
      throw caught instanceof ApiError && caught.status === 404 ? new Error(EXPIRED) : caught;
    }
  };

  if (error) return <p className="error">{error}</p>;
  if (!request) return <p className="muted">Loading…</p>;
  if (connected) {
    return (
      <div className="card stack" role="status">
        <h1><Icon name="check" /> Agent connected</h1>
        <p><strong>{connected.name}</strong> is connected. Returning to {request.client.name} automatically…</p>
        <a className="button primary" href="/wallets" target="_blank" rel="noopener noreferrer">Open wallet dashboard</a>
      </div>
    );
  }

  return (
    <div className="card stack">
      <h1><AgentMark name={request.client.name} /> Connect {request.client.name} to Whale</h1>
      <p>
        The app identifying itself as <strong>{request.client.name}</strong> wants to act as an agent on one of your wallets, inside limits you choose. It will be sent back to{" "}
        <span className="mono">{request.client.redirectHost}</span>.
      </p>
      {request.client.localhost ? (
        <p className="notice">This app runs on your own computer. Continue only if you just started this connection from an app on this device.</p>
      ) : null}
      <AgentConsent
        defaultName={request.client.name}
        returnTo={`/connect?request=${encodeURIComponent(requestId)}`}
        retry="start the connection again from your app"
        onAllow={approve}
        onDeny={deny}
      />
    </div>
  );
}

import { Icon } from "../components/Icon.js";
import { useEffect, useState } from "react";
import { formatSignInMethod } from "../agent-signin.js";
import { api, describe, type Agent, type Wallet } from "../api.js";
import { LimitsFields, limitsFrom } from "../components/LimitsFields.js";

function mcpConfig(origin: string, apiKey: string): string {
  return JSON.stringify({ mcpServers: { whale: { type: "http", url: `${origin}/mcp`, headers: { Authorization: `Bearer ${apiKey}` } } } }, null, 2);
}

export function Agents({ wallet, onChange }: { wallet: Wallet; onChange: (agents: Agent[] | null) => void }) {
  const [copy, setCopy] = useState("Copy link");
  const endpoint = window.location.origin + "/mcp";
  const [agents, setAgents] = useState<Agent[] | null>(null);
  useEffect(() => onChange(agents), [agents, onChange]);
  const [name, setName] = useState("My agent");
  const [limits, setLimits] = useState(limitsFrom(wallet.policy));
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api<{ agents: Agent[] }>(`/api/wallets/${wallet.id}/agents`)
      .then((reply) => setAgents(reply.agents))
      .catch((caught: unknown) => setError(describe(caught)));
  useEffect(() => {
    setAgents(null);
    setError(null);
    void load();
  }, [wallet.id]);
  useEffect(() => {
    setLimits(limitsFrom(wallet.policy));
  }, [wallet.id, wallet.policyVersion]);

  const act = async (work: () => Promise<{ apiKey?: string } | undefined>) => {
    setError(null);
    try {
      const result = await work();
      if (result?.apiKey) setSecret(result.apiKey);
      await load();
    } catch (caught) {
      setError(describe(caught));
    }
  };

  return (
    <div className="card stack">
      <h2><Icon name="plug" /> Connected agents</h2>
      <details id="agents" className="stack">
        <summary>Connect an agent</summary>
        <p>Open your agent’s connector settings. Add Whale using this server link, sign in and review the limits before allowing access.</p>
        <div className="row">
          <input className="endpoint" aria-label="Whale server link" readOnly value={endpoint} onFocus={(event) => event.target.select()} />
          <button onClick={async () => {
            try {
              await navigator.clipboard.writeText(endpoint);
              setCopy("Copied");
              setTimeout(() => setCopy("Copy link"), 2200);
            } catch {
              setCopy("Select and copy the link manually");
            }
          }}><Icon name={copy.startsWith("Copied") ? "check" : "copy"} /> <span aria-live="polite">{copy}</span></button>
        </div>
      </details>
      {secret ? (
        <div className="secret stack">
          <strong>Copy this key now. Whale stores only its hash and cannot show it again.</strong>
          <div className="mono">{secret}</div>
          <pre className="mono">{mcpConfig(window.location.origin, secret)}</pre>
          <button onClick={() => setSecret(null)}>I saved it</button>
        </div>
      ) : null}
      {agents === null ? (
        error ? null : <p className="muted">Loading…</p>
      ) : agents.length > 0 ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Sign-in</th>
                <th>Limits</th>
                <th>Last used</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {agents.map((agent) => (
                <tr key={agent.id}>
                  <td>
                    <strong className="agent-name">{agent.name}</strong>
                  </td>
                  <td>
                    <span className={`badge sign-in sign-in-${agent.signInMethod}`}>{formatSignInMethod(agent)}</span>
                  </td>
                  <td className="muted">
                    {agent.limits.chains.map((chain) => wallet.policy.chains.includes(chain) ? chain : chain + " (not enabled by wallet)").join(", ")} · {agent.limits.actions.join(", ")} · ${agent.limits.maxTxUsd}/tx · ${agent.limits.dailyUsd}/day
                  </td>
                  <td className="muted">{agent.revoked ? "revoked" : agent.lastUsedAt ? `used ${new Date(agent.lastUsedAt).toLocaleString()}` : "never used"}</td>
                  <td>
                    {agent.revoked ? null : (
                      <div className="row">
                        {agent.keyPrefixes.length > 0 ? <button onClick={() => void act(() => api(`/api/agents/${agent.id}/rotate`, { method: "POST", body: {} }))}>New key</button> : null}
                        <button className="danger" onClick={() => void act(() => api(`/api/agents/${agent.id}/revoke`, { method: "POST", body: {} }))}>
                          Revoke
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">No connections yet. Each agent gets its own limits.</p>
      )}
      <details className="stack"><summary>Advanced · Create an API key</summary>
      <fieldset className="stack">
        <legend>New agent with an API key</legend>
        <input value={name} maxLength={64} onChange={(event) => setName(event.target.value)} aria-label="Agent name" />
        <LimitsFields policy={wallet.policy} value={limits} onChange={setLimits} />
        <button className="primary" onClick={() => void act(() => api(`/api/wallets/${wallet.id}/agents`, { method: "POST", body: { name, limits } }))}>
          Create agent
        </button>
      </fieldset></details>
      {error ? <p className="error">{error}</p> : null}
    </div>
  );
}

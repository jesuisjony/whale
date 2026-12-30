import { AgentMark, Connectors } from "../components/Connectors.js";
import { Icon } from "../components/Icon.js";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { openAgentChannel } from "../agent-channel.js";
import { formatSignInMethod } from "../agent-signin.js";
import { api, ApiError, describe, type Agent, type Wallet } from "../api.js";
import { stepUp } from "../stepup.js";
import { LimitsFields, limitsFrom } from "../components/LimitsFields.js";

function mcpConfig(origin: string, apiKey: string): string {
  return JSON.stringify({ mcpServers: { whale: { type: "http", url: `${origin}/mcp`, headers: { Authorization: `Bearer ${apiKey}` } } } }, null, 2);
}

function AgentLimitsEditor({ agent, wallet, close, reload }: { agent: Agent; wallet: Wallet; close: () => void; reload: () => Promise<void> }) {
  const [limits, setLimits] = useState(() => ({
    ...agent.limits,
    chains: agent.limits.chains.filter((chain) => wallet.policy.chains.includes(chain)),
    actions: agent.limits.actions.filter((action) => wallet.policy.actions.includes(action)),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/agents/${agent.id}/limits`, { method: "PUT", body: { limits } }).catch(async (caught: unknown) => {
        if (!(caught instanceof ApiError) || caught.status !== 428) throw caught;
        const assertion = await stepUp({ kind: "agent.limits", agentId: agent.id, limits });
        return api(`/api/agents/${agent.id}/limits`, { method: "PUT", body: { limits, assertion } });
      });
      await reload();
      close();
    } catch (caught) {
      setError(describe(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <fieldset className="stack" disabled={busy}>
      <legend>Edit limits for {agent.name}</legend>
      <p>Tighter limits apply immediately. Expanding access requires your passkey.</p>
      <LimitsFields policy={wallet.policy} value={limits} onChange={setLimits} />
      {error ? <p role="alert" className="error">{error}</p> : null}
      <div className="row">
        <button className="primary" disabled={!limits.chains.length || !limits.actions.length} onClick={() => void save()}>Save limits</button>
        <button onClick={close}>Cancel</button>
      </div>
    </fieldset>
  );
}

export function Agents({ wallet, onChange }: { wallet: Wallet; onChange: (agents: Agent[] | null) => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [copy, setCopy] = useState("Copy link");
  const endpoint = window.location.origin + "/mcp";
  const [agents, setAgents] = useState<Agent[] | null>(null);
  useEffect(() => onChange(agents), [agents, onChange]);
  const [name, setName] = useState("My agent");
  const [limits, setLimits] = useState(limitsFrom(wallet.policy));
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [connecting, setConnecting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const reply = await api<{ agents: Agent[] }>(`/api/wallets/${wallet.id}/agents`);
      if (request !== latest.current) return;
      setAgents(reply.agents);
      setLoadError(null);
    } catch (caught) {
      if (request === latest.current) setLoadError(describe(caught));
    }
  }, [wallet.id]);

  useEffect(() => {
    setAgents(null);
    setError(null);
    setLoadError(null);
    void load();
    const visible = () => {
      if (document.visibilityState === "visible") void load();
    };
    const channel = openAgentChannel();
    if (channel) channel.onmessage = ({ data }) => {
      if (data === "connected") void load();
    };
    window.addEventListener("focus", load);
    document.addEventListener("visibilitychange", visible);
    return () => {
      latest.current++;
      window.removeEventListener("focus", load);
      document.removeEventListener("visibilitychange", visible);
      channel?.close();
    };
  }, [load]);

  useEffect(() => {
    if (!connecting) return;
    let polling = false;
    const timer = window.setInterval(async () => {
      if (polling) return;
      polling = true;
      await load();
      polling = false;
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [connecting, load]);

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
      <h2 id="connections"><Icon name="plug" /> Connected agents</h2>
      <details id="agents" className="stack" onToggle={(event) => setConnecting(event.currentTarget.open)}>
        <summary>Connect an agent</summary>
        <p className="muted">Choose your app for setup instructions in a new tab.</p>
        <Connectors />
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
        loadError ? null : <p className="muted">Loading…</p>
      ) : agents.length > 0 ? (
        <div className="table-wrap">
          <table className="agents">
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
                <Fragment key={agent.id}>
                  <tr>
                    <td>
                      <strong className="agent-name"><AgentMark name={agent.name} /> {agent.name}</strong>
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
                          <button aria-expanded={editing === agent.id} onClick={() => setEditing(editing === agent.id ? null : agent.id)}>Edit limits</button>
                          {agent.keyPrefixes.length > 0 ? <button onClick={() => void act(() => api(`/api/agents/${agent.id}/rotate`, { method: "POST", body: {} }))}>New key</button> : null}
                          <button className="danger" onClick={() => void act(() => api(`/api/agents/${agent.id}/revoke`, { method: "POST", body: {} }))}>
                            Revoke
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                  {!agent.revoked && editing === agent.id ? (
                    <tr>
                      <td colSpan={5}>
                        <AgentLimitsEditor key={wallet.policyVersion} agent={agent} wallet={wallet} close={() => setEditing((id) => id === agent.id ? null : id)} reload={load} />
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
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
      {loadError ? <p className="error">{loadError}</p> : null}
      {error ? <p className="error">{error}</p> : null}
    </div>
  );
}

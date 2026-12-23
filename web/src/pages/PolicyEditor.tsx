import { useEffect, useState } from "react";
import { api, ApiError, describe, type Policy, type Wallet } from "../api.js";
import { profile, validThreshold } from "../profiles.js";
import { WalletActions } from "../components/WalletActions.js";
import { activeRecipients, recipientError, recipientKey } from "../recipients.js";
import { stepUp } from "../stepup.js";
import { resyncDelegation } from "../enclave-delegation.js";
import { addDelegate, addOwnerPasskeys, addPolicies, deletePolicies, type Delegation } from "../turnkey.js";

type Pending = { id: string; document: Policy; requestedAt: string; effectiveAt: string } | null;

function summary(policy: Policy): string {
  const ask = policy.approvalAboveUsd === null ? "no extra approval" : policy.approvalAboveUsd === 0 ? "approval every time" : `asks above $${policy.approvalAboveUsd}`;
  return `${policy.chains.join(", ")} · ${policy.actions.join(", ")} · $${policy.maxTxUsd}/tx · $${policy.dailyUsd}/day · ${policy.maxSlippageBps} bps slippage · ${ask} · ${policy.destinations.length} destinations`;
}

export function PolicyEditor({ wallet, wallets, chains, onSaved }: { wallet: Wallet; wallets: Wallet[]; chains: string[]; onSaved: () => void }) {
  const [draft, setDraft] = useState<Policy>(wallet.policy);
  const [pending, setPending] = useState<Pending>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [destination, setDestination] = useState({ family: "evm" as "evm" | "solana", address: "", label: "" });
  const [drift, setDrift] = useState(false);
  const withActive = activeRecipients(wallets, draft.destinations);
  const problem = destination.address && recipientError(destination, draft.destinations);
  const enclave = wallet.level === "enclave" && wallet.status === "active";

  const loadPending = () =>
    api<{ pending: Pending }>(`/api/wallets/${wallet.id}/policy/pending`)
      .then((reply) => setPending(reply.pending))
      .catch((caught: unknown) => setError(describe(caught)));
  const checkDrift = () => {
    setDrift(false);
    if (!enclave) return Promise.resolve();
    return api<Delegation>(`/api/wallets/${wallet.id}/enclave/delegation`)
      .then((delegation) => setDrift(!delegation.inSync))
      .catch(() => undefined);
  };
  useEffect(() => {
    setDraft(wallet.policy);
    void loadPending();
    void checkDrift();
  }, [wallet.id, wallet.policyVersion, wallet.status]);

  const resync = async () => {
    setError(null);
    setBusy(true);
    try {
      await resyncDelegation({ api, addDelegate, deletePolicies, addPolicies, addOwnerPasskeys }, wallet.id);
      setDrift(false);
    } catch (caught) {
      setError(describe(caught));
    } finally {
      setBusy(false);
    }
  };

  const toggle = <T extends string>(list: T[], item: T): T[] => (list.includes(item) ? list.filter((entry) => entry !== item) : [...list, item]);

  // Narrowing saves at once. A widening comes back 428, and the same document is then approved with the passkey.
  const save = async () => {
    if (!draft.actions.length || !validThreshold(draft.approvalAboveUsd, draft.maxTxUsd)) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    const body = { baseVersion: wallet.policyVersion, document: draft };
    try {
      const result = await api<{ status: string; effectiveAt?: string }>(`/api/wallets/${wallet.id}/policy`, { method: "PUT", body }).catch(async (caught: unknown) => {
        if (!(caught instanceof ApiError) || caught.status !== 428) throw caught;
        const assertion = await stepUp({ kind: "policy.widen", walletId: wallet.id, baseVersion: wallet.policyVersion, document: draft });
        return api<{ status: string; effectiveAt?: string }>(`/api/wallets/${wallet.id}/policy`, { method: "PUT", body: { ...body, assertion } });
      });
      if (result.status === "scheduled") {
        setDraft(wallet.policy);
        setMessage(`This loosens the wallet, so it applies at ${new Date(result.effectiveAt ?? "").toLocaleString()}. You can cancel it until then.`);
      } else if (result.status === "applied") setMessage("Saved. Tighter limits apply now.");
      else setMessage("Nothing changed.");
      onSaved();
      await loadPending();
    } catch (caught) {
      setError(describe(caught));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    await api(`/api/wallets/${wallet.id}/policy/pending`, { method: "DELETE" }).catch((caught: unknown) => setError(describe(caught)));
    await loadPending();
  };

  const number = (key: "maxTxUsd" | "dailyUsd" | "maxSlippageBps") => (
    <input type="number" min={1} value={draft[key]} onChange={(event) => setDraft({ ...draft, [key]: Number(event.target.value) })} />
  );

  return (
    <div className="card stack">
      <h2 id="limits">Wallet permissions</h2>
      {drift && enclave ? (
        <div className="notice row">
          <span>The enclave's Turnkey policy no longer matches this policy. Until you update it, Turnkey keeps the old rules.</span>
          <button disabled={busy} onClick={() => void resync()}>Update with passkey</button>
        </div>
      ) : null}
      {pending ? (
        <div className="notice stack">
          <span>A loosening waits until {new Date(pending.effectiveAt).toLocaleString()}. The form below shows the policy in force now.</span>
          <span className="muted">Now: {summary(wallet.policy)}</span>
          <span>Then: {summary(pending.document)}</span>
          <div className="row">
            <button onClick={() => void cancel()}>Cancel it</button>
          </div>
        </div>
      ) : null}
      <p>When should agents ask you? <span className="badge">Saved · {profile(wallet.policy.approvalAboveUsd)}</span></p>
      <fieldset className="profiles" disabled={busy}>
        <legend>Approval mode for all agents on this wallet</legend>
        {(["Manual", "Partial", "Full"] as const).map((mode) => (
          <label key={mode}>
            <input type="radio" name="approval" checked={profile(draft.approvalAboveUsd) === mode}
              onChange={() => {
                setMessage(null);
                setDraft({ ...draft, approvalAboveUsd: mode === "Manual" ? 0 : mode === "Full" ? null :
                  wallet.policy.approvalAboveUsd || NaN });
              }} />
            <strong>{mode}</strong>
            <span>{mode === "Manual" ? "Ask me every time." : mode === "Partial" ? "Ask above my amount." : "No extra approval within my limits."}</span>
          </label>
        ))}
      </fieldset>
      <div className="step stack" key={profile(draft.approvalAboveUsd)} aria-live="polite">
        {profile(draft.approvalAboveUsd) === "Partial" && <label>Ask above (USD)
          <input type="number" step="any" inputMode="decimal" disabled={busy}
            value={Number.isNaN(draft.approvalAboveUsd) ? "" : draft.approvalAboveUsd ?? ""}
            onChange={(event) => setDraft({ ...draft, approvalAboveUsd: event.target.valueAsNumber || NaN })} />
          {!validThreshold(draft.approvalAboveUsd, draft.maxTxUsd) && <span>Enter an amount greater than zero and below your transaction cap.</span>}
        </label>}
        <p className="muted">Applies to eligible swaps, bridges and transfers. Caps of ${draft.maxTxUsd} per transaction and ${draft.dailyUsd} per day still apply. External recipients still require passkey approval for each live send. This does not enable live sends.</p>
      </div>
      <details open id="permission-editor" className="stack">
        <summary>Review or edit networks and limits</summary>
        <p className="muted">Changes apply only after you save. Version {wallet.policyVersion} is in effect.</p>
      <fieldset>
        <legend>Networks</legend>
        <div className="row">
          {chains.map((chain) => (
            <label key={chain} className="row">
              <input type="checkbox" checked={draft.chains.includes(chain)} onChange={() => setDraft({ ...draft, chains: toggle(draft.chains, chain) })} /> {chain}
            </label>
          ))}
        </div>
      </fieldset>
      <WalletActions actions={draft.actions} onChange={(actions) => setDraft({ ...draft, actions })} />
      <div className="grid">
        <label>Per transaction, USD{number("maxTxUsd")}</label>
        <label>Per day, USD{number("dailyUsd")}</label>
        <label>Price tolerance (100 bps = 1%){number("maxSlippageBps")}</label>
      </div>
      <fieldset className="stack">
        <legend>Transfer and bridge recipients</legend>
        <p>Only listed addresses can receive transfers or bridges. Your active wallets follow your limits. Each live send to an external recipient requires a fresh passkey approval.</p>
        <button
          disabled={busy || withActive.length === draft.destinations.length}
          onClick={() => setDraft({ ...draft, destinations: withActive })}
        >
          Include my active wallets
        </button>
        <p className="muted">Review each address before saving. Remove any you want to exclude. Frozen wallets cannot receive funds.</p>
        {draft.destinations.map((entry) => (
          <div key={recipientKey(entry)} className="row">
            <span>{entry.family === "evm" ? "EVM" : "Solana"}</span> <span className="mono">{entry.address}</span> <span className="muted">{entry.label}</span>
            <button onClick={() => setDraft({ ...draft, destinations: draft.destinations.filter((item) => item !== entry) })}>Remove</button>
          </div>
        ))}
        <div className="row">
          <select aria-label="Network family" value={destination.family} onChange={(event) => setDestination({ ...destination, family: event.target.value as "evm" | "solana" })}>
            <option value="evm">EVM</option>
            <option value="solana">Solana</option>
          </select>
          <input placeholder="Address" value={destination.address} onChange={(event) => setDestination({ ...destination, address: event.target.value.trim() })} />
          <input placeholder="Label" value={destination.label} maxLength={64} onChange={(event) => setDestination({ ...destination, label: event.target.value })} />
          <button
            disabled={!destination.address || !destination.label.trim() || !!problem}
            onClick={() => {
              setDraft({ ...draft, destinations: [...draft.destinations, destination] });
              setDestination({ ...destination, address: "", label: "" });
            }}
          >
            Add
          </button>
        </div>
        {problem && <p className="error" role="alert">{problem}</p>}
      </fieldset>
      </details>
      {JSON.stringify({ ...draft, approvalAboveUsd: null }) !== JSON.stringify({ ...wallet.policy, approvalAboveUsd: null }) &&
        <p className="notice">Saving will also update the network or spending settings you edited. Review them above before continuing.</p>}
      <div className="row">
        <button className="primary" disabled={busy || !draft.actions.length || !validThreshold(draft.approvalAboveUsd, draft.maxTxUsd)} onClick={() => void save()}>
          {busy ? "Saving…" : "Save permissions"}
        </button>
        <span className="muted">Tightening applies now. Loosening needs your passkey and waits 24 hours.</span>
      </div>
      {message ? <p role="status">{message}</p> : null}
      {error ? <p className="error">{error}</p> : null}
    </div>
  );
}

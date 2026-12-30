import { Network } from "../components/Network.js";
import { useEffect, useState } from "react";
import { api, describe, type Agent, type Wallet } from "../api.js";
import { AvatarPicker } from "../components/Avatar.js";
import { FreezeControl } from "../components/FreezeControl.js";
import { LiveControl } from "../components/LiveControl.js";
import { WalletOverview } from "../components/WalletOverview.js";
import { Icon, WalletStatus } from "../components/Icon.js";
import { NextStep } from "../components/NextStep.js";
import { networkStates } from "../network-states.js";
import { Agents } from "./Agents.js";
import { EnclaveSetup } from "./EnclaveSetup.js";
import { PolicyEditor } from "./PolicyEditor.js";
import { SignerSetup } from "./SignerSetup.js";

function WalletNetworks({ chains, allowed }: { chains: string[]; allowed: string[] }) {
  const networks = networkStates(chains, allowed);
  return (
    <details className="card stack">
      <summary>Networks · {networks.filter(item => item.status === "Allowed").length} of {networks.length} allowed</summary>
      <ul className="networks">
        {networks.map(({ chain, status }) => (
          <li key={chain}>
            <Network chain={chain} />
            <small className={status === "Allowed" ? "allowed" : "muted"}>{status}</small>
          </li>
        ))}
      </ul>
      {networks.some(({ status }) => status === "Not enabled") && (
        <p className="muted">You can enable more networks under “Review or edit networks and limits” below.</p>
      )}
    </details>
  );
}

export function WalletDetail({ walletId, chains }: { walletId: string; chains: string[] }) {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [wallets, setWallets] = useState<Wallet[] | null>(null);
  const wallet = wallets?.find((entry) => entry.id === walletId);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api<{ wallets: Wallet[] }>("/api/wallets")
      .then((reply) => setWallets(reply.wallets))
      .catch((caught: unknown) => setError(describe(caught)));
  useEffect(() => {
    void load();
  }, [walletId]);

  if (!wallets) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;
  if (!wallet) return <p className="error">This wallet does not exist or is not yours.</p>;
  const settingUp = wallet.level === "enclave" && wallet.status === "pending";

  return (
    <div className="stack">
      <div className="heading">
        <div>
          <span className="kicker">{wallet.level === "enclave" ? "Passkey wallet" : "Self-hosted wallet"}</span>
          <div className="wallet-name">
            <AvatarPicker
              identifier={wallet.id}
              avatarId={wallet.avatarId}
              target="wallet"
              onSave={(avatarId) => setWallets((current) => current?.map((entry) => entry.id === wallet.id ? { ...entry, avatarId } : entry) ?? null)}
            />
            <h1>{wallet.label}</h1>
          </div>
        </div>
        <WalletStatus wallet={wallet} />
      </div>
      <LiveControl key={wallet.id} wallet={wallet} onChange={(live) => setWallets((current) => current?.map((entry) => entry.id === wallet.id ? { ...entry, live } : entry) ?? null)} />
      {error ? <p className="error">{error}</p> : null}
      <NextStep wallets={[wallet]} detail agents={agents} />
      {settingUp && <div id="setup" className="setup-grid">
        <EnclaveSetup wallet={wallet} onDone={() => void load()} />
        <aside className="card stack">
          <span className="kicker">Wallet overview</span>
          <h2>Saved limits</h2>
          <dl>{[["Actions", wallet.policy.actions.join(", ") || "None"], ["Per transaction", "$" + wallet.policy.maxTxUsd], ["Daily limit", "$" + wallet.policy.dailyUsd]].map(([label, value]) =>
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
          <a href="#limits" onClick={() => { const panel = document.querySelector<HTMLDetailsElement>("#permission-editor"); if (panel) panel.open = true; }}>Review limits ↓</a>
        </aside>
      </div>}
      {wallet.level === "self_hosted" && wallet.status === "pending" ? <div id="setup"><SignerSetup wallet={wallet} /></div> : null}
      {wallet.status !== "pending" && <nav className="wallet-tools" aria-label="Wallet controls">
        <a href="#connections"><Icon name="plug" /> Agents</a>
        <a href="#limits"><Icon name="sliders-horizontal" /> Limits</a>
        <a href="#freeze"><Icon name="lock" /> {wallet.status === "frozen" ? "Unfreeze" : "Freeze"}</a>
      </nav>}
      <WalletOverview wallet={wallet} />
      <div id="freeze"><FreezeControl wallet={wallet} reload={load} /></div>
      <WalletNetworks chains={chains} allowed={wallet.policy.chains} />
      <PolicyEditor wallet={wallet} wallets={wallets} chains={chains} onSaved={() => void load()} />
      <Agents wallet={wallet} onChange={setAgents} />
    </div>
  );
}

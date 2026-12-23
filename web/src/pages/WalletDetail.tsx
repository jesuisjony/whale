import { useEffect, useState } from "react";
import { api, describe, type Agent, type Wallet } from "../api.js";
import { AvatarPicker } from "../components/Avatar.js";
import { FreezeControl } from "../components/FreezeControl.js";
import { WalletOverview } from "../components/WalletOverview.js";
import { WalletStatus } from "../components/Icon.js";
import { NextStep } from "../components/NextStep.js";
import { networkStates } from "../network-states.js";
import { Agents } from "./Agents.js";
import { EnclaveSetup } from "./EnclaveSetup.js";
import { PolicyEditor } from "./PolicyEditor.js";
import { SignerSetup } from "./SignerSetup.js";

function WalletNetworks({ chains, allowed }: { chains: string[]; allowed: string[] }) {
  const networks = networkStates(chains, allowed);
  return (
    <section className="card">
      <h2>Networks</h2>
      <ul className="networks">
        {networks.map(({ chain, status }) => (
          <li key={chain}>
            <span>{chain}</span>
            <small className={status === "Allowed" ? "allowed" : "muted"}>{status}</small>
          </li>
        ))}
      </ul>
      {networks.some(({ status }) => status === "Not enabled") && (
        <p className="muted">You can enable more networks under “Review or edit networks and limits” below.</p>
      )}
    </section>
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
      <p className="muted">{wallet.live ? "Live wallet · Transactions can move funds." : "Preview mode · Transactions won’t move funds."}</p>
      {error ? <p className="error">{error}</p> : null}
      <WalletOverview wallet={wallet} />
      <NextStep wallets={[wallet]} detail agents={agents} />
      <div id="freeze"><FreezeControl wallet={wallet} reload={load} /></div>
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
      <WalletNetworks chains={chains} allowed={wallet.policy.chains} />
      <PolicyEditor wallet={wallet} wallets={wallets} chains={chains} onSaved={() => void load()} />
      <Agents wallet={wallet} onChange={setAgents} />
    </div>
  );
}
